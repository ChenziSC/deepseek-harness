/** Candidate construction, comparison, and explicit application CLI commands. */

import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { CliOutput } from '../../cli/options.ts'
import { verifyKnowledgeIndex } from '../../index-format.ts'
import { loadDenseEncoder } from '../../model-runtime.ts'
import { loadBgeChunkTokenizer } from '../../tokenizer.ts'
import { applyKnowledgeCandidate } from './apply.ts'
import {
  buildKnowledgeCandidate,
  loadKnowledgeCandidateBuild,
  type KnowledgeCandidateBuildResult,
} from './candidate-build.ts'
import {
  assertCorpusPathClean,
  loadMaintenanceWorkspace,
  parseApplyOptions,
  parseCommonOptions,
  type MaintenanceCommandOptions,
} from './cli-support.ts'
import { compareKnowledgeCandidate } from './compare.ts'
import { parseKnowledgeValidationCasesJsonl } from './input-records.ts'
import { loadKnowledgeMaterialization } from './materialize.ts'
import { maintenanceSha256, renderMaintenanceJson } from './records.ts'
import { deriveKnowledgeChangeState } from './state.ts'

function assertCandidateBuildLinks(
  result: KnowledgeCandidateBuildResult,
  options: MaintenanceCommandOptions,
  round: number,
  proposalSha256: string,
  preflightSha256: string,
  candidateCorpusSha256: string,
  currentIndexFingerprint: string,
): void {
  if (result.changeId !== options.changeId
    || result.round !== round
    || result.proposalSha256 !== proposalSha256
    || result.preflightSha256 !== preflightSha256
    || result.candidateCorpusSha256 !== candidateCorpusSha256
    || result.currentIndexFingerprint !== currentIndexFingerprint) {
    throw new TypeError(`change ${options.changeId} candidate build belongs to different immutable inputs`)
  }
}

/** Build or verify the immutable candidate index for the approved round. */
export async function runBuildCandidate(argv: readonly string[], stdout: CliOutput): Promise<number> {
  const options = parseCommonOptions(argv)
  if (options.round !== undefined) throw new TypeError('build-candidate does not accept --round')
  const { config, snapshot } = await loadMaintenanceWorkspace(options)
  if (deriveKnowledgeChangeState(snapshot, config.maxReviewRounds) !== 'approved') {
    throw new TypeError(`change ${options.changeId} requires an approved decision before candidate construction`)
  }
  const selected = snapshot.rounds.at(-1)
  if (selected === undefined
    || selected.preflight?.candidateCorpusSha256 === undefined
    || selected.preflightText === undefined
    || snapshot.decision?.decision !== 'approved') {
    throw new TypeError(`change ${options.changeId} does not contain a complete approved round`)
  }
  const roundRoot = join(
    options.workspace,
    config.cacheRoot,
    options.changeId,
    'rounds',
    String(selected.round).padStart(3, '0'),
  )
  const materializedDir = join(roundRoot, 'materialized')
  const materialization = await loadKnowledgeMaterialization(materializedDir)
  if (materialization.candidateCorpusSha256 !== selected.preflight.candidateCorpusSha256) {
    throw new TypeError(`change ${options.changeId} cached candidate corpus does not match the approved preflight`)
  }
  const proposalSha256 = maintenanceSha256(selected.proposalText)
  const preflightSha256 = maintenanceSha256(selected.preflightText)
  const candidateIndexDir = join(roundRoot, 'candidate-index')
  const reportPath = join(roundRoot, 'candidate-build.json')
  try {
    const existing = await loadKnowledgeCandidateBuild(reportPath, candidateIndexDir)
    assertCandidateBuildLinks(
      existing,
      options,
      selected.round,
      proposalSha256,
      preflightSha256,
      materialization.candidateCorpusSha256,
      snapshot.request.currentIndexFingerprint,
    )
    stdout.write(`${JSON.stringify({ ...existing, candidateIndexDir, reportPath, reused: true })}\n`)
    return 0
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const currentIndexDir = join(options.workspace, config.currentIndexDir)
  const current = await verifyKnowledgeIndex(currentIndexDir)
  if (config.modelCacheDir === undefined) {
    throw new TypeError('maintenance.json modelCacheDir is required to load the approved tokenizer')
  }
  const modelCacheDir = join(options.workspace, config.modelCacheDir)
  const tokenizer = await loadBgeChunkTokenizer({
    cacheDir: modelCacheDir,
    localFilesOnly: true,
    modelId: current.chunking.tokenizerModelId,
    revision: current.chunking.tokenizerRevision,
  })
  const encoder = current.dense === undefined
    ? undefined
    : await loadDenseEncoder({
      cacheDir: modelCacheDir,
      localFilesOnly: true,
      modelId: current.dense.modelId,
      revision: current.dense.revision,
      dtype: current.dense.dtype,
      modelFile: current.dense.modelFile,
      dimensions: current.dense.dimensions,
      maxTokens: current.dense.maxTokens,
      queryPrefix: current.dense.queryPrefix,
    })
  try {
    const result = await buildKnowledgeCandidate({
      changeId: options.changeId,
      round: selected.round,
      proposalSha256,
      preflightSha256,
      candidateCorpusPath: join(materializedDir, 'corpus.jsonl'),
      candidateCorpusSha256: materialization.candidateCorpusSha256,
      currentIndexDir,
      currentIndexFingerprint: snapshot.request.currentIndexFingerprint,
      outputDir: candidateIndexDir,
      reportPath,
      tokenizer,
      ...(encoder === undefined ? {} : { encoder }),
      embeddingBatchSize: config.embeddingBatchSize,
      ...(config.derivedCacheDir === undefined
        ? {}
        : { derivedCacheDir: join(options.workspace, config.derivedCacheDir) }),
      ...(config.vectorCacheDir === undefined
        ? {}
        : { vectorCacheDir: join(options.workspace, config.vectorCacheDir) }),
    })
    stdout.write(`${JSON.stringify({ ...result, candidateIndexDir, reportPath, reused: false })}\n`)
    return 0
  } finally {
    await encoder?.dispose()
  }
}

/** Run final-round and core retrieval cases and persist the immutable summary. */
export async function runCompare(
  argv: readonly string[],
  stdout: CliOutput,
  stderr: CliOutput,
): Promise<number> {
  const options = parseCommonOptions(argv)
  if (options.round !== undefined) throw new TypeError('compare does not accept --round')
  const { config, changeDir, snapshot } = await loadMaintenanceWorkspace(options)
  if (deriveKnowledgeChangeState(snapshot, config.maxReviewRounds) !== 'approved') {
    throw new TypeError(`change ${options.changeId} requires an approved decision before comparison`)
  }
  const selected = snapshot.rounds.at(-1)
  if (selected?.preflight?.candidateCorpusSha256 === undefined
    || selected.preflightText === undefined
    || selected.validationCases === undefined
    || selected.validationCasesText === undefined
    || snapshot.decisionText === undefined) {
    throw new TypeError(`change ${options.changeId} does not contain a complete approved round`)
  }
  const roundName = String(selected.round).padStart(3, '0')
  const roundRoot = join(options.workspace, config.cacheRoot, options.changeId, 'rounds', roundName)
  const materializedDir = join(roundRoot, 'materialized')
  const candidateIndexDir = join(roundRoot, 'candidate-index')
  const [materialization, build, coreCasesText] = await Promise.all([
    loadKnowledgeMaterialization(materializedDir),
    loadKnowledgeCandidateBuild(join(roundRoot, 'candidate-build.json'), candidateIndexDir),
    readFile(join(options.workspace, config.coreValidationCasesPath), 'utf8'),
  ])
  assertCandidateBuildLinks(
    build,
    options,
    selected.round,
    maintenanceSha256(selected.proposalText),
    maintenanceSha256(selected.preflightText),
    materialization.candidateCorpusSha256,
    snapshot.request.currentIndexFingerprint,
  )
  const comparisonReportRelativePath = join(options.changeId, 'rounds', roundName, 'comparison.json')
  const validation = await compareKnowledgeCandidate({
    changeId: options.changeId,
    round: selected.round,
    proposalSha256: maintenanceSha256(selected.proposalText),
    decisionSha256: maintenanceSha256(snapshot.decisionText),
    validationCasesSha256: maintenanceSha256(selected.validationCasesText),
    candidateCorpusPath: join(materializedDir, 'corpus.jsonl'),
    candidateCorpusSha256: materialization.candidateCorpusSha256,
    currentIndexDir: join(options.workspace, config.currentIndexDir),
    currentIndexFingerprint: snapshot.request.currentIndexFingerprint,
    candidateIndexDir,
    candidateIndexFingerprint: build.candidateIndexFingerprint,
    ...(config.modelCacheDir === undefined
      ? {}
      : { modelCacheDir: join(options.workspace, config.modelCacheDir) }),
    cases: [...selected.validationCases, ...parseKnowledgeValidationCasesJsonl(coreCasesText)],
    targetMaxRank: config.targetMaxRank,
    maxRecall10Regression: config.maxRecall10Regression,
    maxNdcg10Regression: config.maxNdcg10Regression,
    buildStatistics: build.buildStatistics,
    comparisonReportPath: join(options.workspace, config.cacheRoot, comparisonReportRelativePath),
    comparisonReportRelativePath,
  })
  const validationPath = join(changeDir, 'candidate-validation.json')
  await writeFile(validationPath, renderMaintenanceJson(validation), { flag: 'wx' })
  const summary = JSON.stringify({
    changeId: options.changeId,
    round: selected.round,
    passed: validation.passed,
    validationPath,
    comparisonReportPath: validation.comparisonReportPath,
  })
  if (!validation.passed) {
    stderr.write(`dsh-knowledge-maintenance: candidate validation failed ${summary}\n`)
    return 2
  }
  stdout.write(`${summary}\n`)
  return 0
}

/** Apply one ready candidate after exact change-id confirmation. */
export async function runApply(argv: readonly string[], stdout: CliOutput): Promise<number> {
  const options = parseApplyOptions(argv)
  if (options.confirmation !== options.changeId) throw new TypeError('--confirm must exactly match --change')
  const { config, changeDir, snapshot } = await loadMaintenanceWorkspace(options)
  if (deriveKnowledgeChangeState(snapshot, config.maxReviewRounds) !== 'ready_to_apply') {
    throw new TypeError(`change ${options.changeId} is not ready to apply`)
  }
  const selected = snapshot.rounds.at(-1) as (typeof snapshot.rounds)[number]
  const validation = snapshot.candidateValidation as NonNullable<typeof snapshot.candidateValidation>
  const roundName = String(selected.round).padStart(3, '0')
  const roundRoot = join(options.workspace, config.cacheRoot, options.changeId, 'rounds', roundName)
  const materializedDir = join(roundRoot, 'materialized')
  const materialization = await loadKnowledgeMaterialization(materializedDir)
  if (materialization.candidateCorpusSha256 !== validation.candidateCorpusSha256) {
    throw new TypeError(`change ${options.changeId} materialization does not match candidate validation`)
  }
  const application = await applyKnowledgeCandidate({
    changeId: options.changeId,
    round: selected.round,
    operatorIdentity: options.operatorIdentity,
    corpusPath: join(options.workspace, config.corpusPath),
    baseCorpusSha256: snapshot.request.baseCorpusSha256,
    candidateCorpusPath: join(materializedDir, 'corpus.jsonl'),
    candidateCorpusSha256: materialization.candidateCorpusSha256,
    currentIndexDir: join(options.workspace, config.currentIndexDir),
    currentIndexFingerprint: snapshot.request.currentIndexFingerprint,
    candidateIndexDir: join(roundRoot, 'candidate-index'),
    candidateValidation: validation,
    comparisonReportPath: join(options.workspace, config.cacheRoot, validation.comparisonReportPath),
    operationCounts: materialization.operationCounts,
    applicationPath: join(changeDir, 'application.json'),
    pendingApplicationPath: join(options.workspace, config.cacheRoot, options.changeId, 'application.pending.json'),
    assertCorpusClean: () => assertCorpusPathClean(options.workspace, config.corpusPath),
  })
  stdout.write(`${JSON.stringify({
    ...application,
    applicationPath: join(changeDir, 'application.json'),
    nextSteps: ['review the source and audit diff', 'commit and publish through the existing repository workflow'],
  })}\n`)
  return 0
}
