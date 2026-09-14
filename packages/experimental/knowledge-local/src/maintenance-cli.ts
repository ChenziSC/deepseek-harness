/** CLI adaptation for the offline auditable knowledge-maintenance workflow. */

import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { CliOutput } from './cli/options.ts'
import { knowledgeIndexFingerprint } from './offline/maintenance/candidate-build.ts'
import {
  assertCorpusPathClean,
  loadMaintenanceWorkspace,
  parseCommonOptions,
  parseCreateOptions,
  readGit,
  withMaintenanceCommandLock,
} from './offline/maintenance/cli-support.ts'
import { runApply, runBuildCandidate, runCompare } from './offline/maintenance/cli-finalize.ts'
import { createWorkspaceEvidenceReader } from './offline/maintenance/evidence.ts'
import { parseKnowledgeMaintenanceConfig } from './offline/maintenance/input-records.ts'
import { ensureKnowledgeMaterialization } from './offline/maintenance/materialize.ts'
import { runKnowledgePreflight } from './offline/maintenance/preflight.ts'
import { maintenanceSha256, renderMaintenanceJson } from './offline/maintenance/records.ts'
import { deriveKnowledgeChangeState } from './offline/maintenance/state.ts'

const HELP = `Usage: dsh-knowledge-maintenance <command> [options]

Commands:
  create       Freeze the source corpus, Git revision, and current index identity
  status       Validate immutable records and print the derived change state
  materialize  Build one candidate Generic JSONL corpus without editing the source
  preflight    Check evidence, references, validation coverage, and the candidate corpus
  record-decision  Bind a final approved or rejected review to immutable input digests
  build-candidate  Build and verify the approved candidate index with reusable caches
  compare          Run approved cases against current and candidate indexes
  apply            Apply a validated candidate after explicit operator confirmation`

async function runCreate(argv: readonly string[], stdout: CliOutput): Promise<number> {
  const options = parseCreateOptions(argv)
  const config = parseKnowledgeMaintenanceConfig(await readFile(join(options.workspace, 'maintenance.json'), 'utf8'))
  await assertCorpusPathClean(options.workspace, config.corpusPath)
  const corpusText = await readFile(join(options.workspace, config.corpusPath), 'utf8')
  const [revisionOutput, committedCorpus] = await Promise.all([
    readGit(options.workspace, ['rev-parse', 'HEAD']),
    readGit(options.workspace, ['show', `HEAD:${config.corpusPath}`]),
  ])
  if (maintenanceSha256(committedCorpus) !== maintenanceSha256(corpusText)) {
    throw new TypeError(`knowledge corpus ${config.corpusPath} does not match HEAD`)
  }
  const request = {
    formatVersion: 1 as const,
    changeId: options.changeId,
    createdAt: new Date().toISOString(),
    summary: options.summary,
    intent: options.intent,
    repositoryRevision: revisionOutput.trim(),
    corpusPath: config.corpusPath,
    baseCorpusSha256: maintenanceSha256(corpusText),
    currentIndexFingerprint: await knowledgeIndexFingerprint(join(options.workspace, config.currentIndexDir)),
    requestedBy: options.requestedBy,
  }
  const changesRoot = join(options.workspace, '.knowledge-maintenance', 'changes')
  const changeDir = join(changesRoot, options.changeId)
  await mkdir(changesRoot, { recursive: true })
  await mkdir(changeDir)
  try {
    await mkdir(join(changeDir, 'rounds'))
    await writeFile(join(changeDir, 'request.json'), renderMaintenanceJson(request), { flag: 'wx' })
    await writeFile(join(changeDir, 'evidence.jsonl'), '', { flag: 'wx' })
  } catch (error) {
    await rm(changeDir, { recursive: true, force: true })
    throw error
  }
  stdout.write(`${JSON.stringify({ ...request, changeDir })}\n`)
  return 0
}

async function runPreflight(argv: readonly string[], stdout: CliOutput, stderr: CliOutput): Promise<number> {
  const options = parseCommonOptions(argv)
  if (options.round === undefined) throw new TypeError('--round is required')
  const { config, changeDir, snapshot } = await loadMaintenanceWorkspace(options)
  deriveKnowledgeChangeState(snapshot, config.maxReviewRounds)
  const selected = snapshot.rounds.find(entry => entry.round === options.round)
  if (selected === undefined) throw new TypeError(`change ${options.changeId} does not contain round ${options.round}`)
  if (selected.validationCases === undefined || selected.validationCasesText === undefined) {
    throw new TypeError(`change ${options.changeId} round ${options.round} does not contain validation-cases.jsonl`)
  }
  if (selected.preflight !== undefined) {
    throw new TypeError(`change ${options.changeId} round ${options.round} already contains immutable preflight.json`)
  }
  const corpusPath = join(options.workspace, config.corpusPath)
  const baseCorpusText = await readFile(corpusPath, 'utf8')
  const result = await runKnowledgePreflight({
    request: snapshot.request,
    evidence: snapshot.evidence,
    proposal: selected.proposal,
    proposalText: selected.proposalText,
    validationCases: selected.validationCases,
    validationCasesText: selected.validationCasesText,
    baseCorpusText,
    readEvidence: createWorkspaceEvidenceReader(options.workspace),
  })
  if (result.materialization !== undefined) {
    const outputDir = join(
      options.workspace,
      config.cacheRoot,
      options.changeId,
      'rounds',
      String(options.round).padStart(3, '0'),
      'materialized',
    )
    const manifest = await ensureKnowledgeMaterialization(outputDir, snapshot.request, selected.proposal, corpusPath)
    /* v8 ignore next 3 -- both digests come from the same deterministic materialization in this command. */
    if (manifest.candidateCorpusSha256 !== result.materialization.candidateCorpusSha256) {
      throw new TypeError('candidate materialization digest changed during preflight')
    }
  }
  const preflightPath = join(changeDir, 'rounds', String(options.round).padStart(3, '0'), 'preflight.json')
  await writeFile(preflightPath, renderMaintenanceJson(result.preflight), { flag: 'wx' })
  const summary = JSON.stringify({
    changeId: options.changeId,
    round: options.round,
    passed: result.preflight.passed,
    preflightPath,
    failedChecks: result.preflight.checks.filter(check => !check.passed).length,
  })
  if (!result.preflight.passed) {
    stderr.write(`dsh-knowledge-maintenance: preflight failed ${summary}\n`)
    return 2
  }
  stdout.write(`${summary}\n`)
  return 0
}

async function runRecordDecision(argv: readonly string[], stdout: CliOutput): Promise<number> {
  const options = parseCommonOptions(argv)
  if (options.round === undefined) throw new TypeError('--round is required')
  const { config, changeDir, snapshot } = await loadMaintenanceWorkspace(options)
  deriveKnowledgeChangeState(snapshot, config.maxReviewRounds)
  if (snapshot.decision !== undefined) {
    throw new TypeError(`change ${options.changeId} already contains immutable decision.json`)
  }
  const selected = snapshot.rounds.at(-1)
  if (selected === undefined || selected.round !== options.round) {
    throw new TypeError(`round ${options.round} is not the final round for change ${options.changeId}`)
  }
  if (selected.preflight?.passed !== true || selected.preflightText === undefined) {
    throw new TypeError(`change ${options.changeId} round ${options.round} requires a passing preflight`)
  }
  if (selected.review === undefined || selected.reviewText === undefined) {
    throw new TypeError(`change ${options.changeId} round ${options.round} does not contain review.json`)
  }
  if (selected.review.decision === 'changes_requested') {
    throw new TypeError(`change ${options.changeId} round ${options.round} requested changes and is not final`)
  }
  const decision = {
    formatVersion: 1 as const,
    changeId: options.changeId,
    round: options.round,
    decision: selected.review.decision,
    proposalSha256: maintenanceSha256(selected.proposalText),
    preflightSha256: maintenanceSha256(selected.preflightText),
    reviewSha256: maintenanceSha256(selected.reviewText),
    recordedAt: new Date().toISOString(),
  }
  const decisionPath = join(changeDir, 'decision.json')
  await writeFile(decisionPath, renderMaintenanceJson(decision), { flag: 'wx' })
  stdout.write(`${JSON.stringify({ ...decision, decisionPath })}\n`)
  return 0
}

async function runStatus(argv: readonly string[], stdout: CliOutput): Promise<number> {
  const options = parseCommonOptions(argv)
  if (options.round !== undefined) throw new TypeError('status does not accept --round')
  const { config, snapshot } = await loadMaintenanceWorkspace(options)
  stdout.write(`${JSON.stringify({
    changeId: options.changeId,
    state: deriveKnowledgeChangeState(snapshot, config.maxReviewRounds),
    round: snapshot.rounds.at(-1)?.round ?? null,
  })}\n`)
  return 0
}

async function runMaterialize(argv: readonly string[], stdout: CliOutput): Promise<number> {
  const options = parseCommonOptions(argv)
  if (options.round === undefined) throw new TypeError('--round is required')
  const { config, snapshot } = await loadMaintenanceWorkspace(options)
  deriveKnowledgeChangeState(snapshot, config.maxReviewRounds)
  const selected = snapshot.rounds.find(entry => entry.round === options.round)
  if (selected === undefined) throw new TypeError(`change ${options.changeId} does not contain round ${options.round}`)
  const outputDir = join(
    options.workspace,
    config.cacheRoot,
    options.changeId,
    'rounds',
    String(options.round).padStart(3, '0'),
    'materialized',
  )
  const manifest = await ensureKnowledgeMaterialization(
    outputDir,
    snapshot.request,
    selected.proposal,
    join(options.workspace, config.corpusPath),
  )
  stdout.write(`${JSON.stringify({ ...manifest, outputDir })}\n`)
  return 0
}

/**
 * Execute the deterministic maintenance CLI.
 * @param argv - arguments after the executable name.
 * @param stdout - destination for successful JSON summaries.
 * @param stderr - destination for validation and execution failures.
 * @returns zero on success or two on invalid input or failed execution.
 */
export async function runMaintenanceCli(
  argv: readonly string[],
  stdout: CliOutput,
  stderr: CliOutput,
): Promise<number> {
  try {
    if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h') {
      stdout.write(`${HELP}\n`)
      return 0
    }
    const [command, ...options] = argv
    if (command === 'create') return await withMaintenanceCommandLock(options, () => runCreate(options, stdout))
    if (command === 'status') return await runStatus(options, stdout)
    if (command === 'materialize') {
      return await withMaintenanceCommandLock(options, () => runMaterialize(options, stdout))
    }
    if (command === 'preflight') {
      return await withMaintenanceCommandLock(options, () => runPreflight(options, stdout, stderr))
    }
    if (command === 'record-decision') {
      return await withMaintenanceCommandLock(options, () => runRecordDecision(options, stdout))
    }
    if (command === 'build-candidate') {
      return await withMaintenanceCommandLock(options, () => runBuildCandidate(options, stdout))
    }
    if (command === 'compare') {
      return await withMaintenanceCommandLock(options, () => runCompare(options, stdout, stderr))
    }
    if (command === 'apply') return await withMaintenanceCommandLock(options, () => runApply(options, stdout))
    stderr.write(`dsh-knowledge-maintenance: unknown command "${command}"\n`)
    return 2
  } catch (error) {
    stderr.write(`dsh-knowledge-maintenance: ${error instanceof Error ? error.message : String(error)}\n`)
    return 2
  }
}
