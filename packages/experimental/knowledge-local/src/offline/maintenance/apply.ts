/** Explicit, recoverable application of one fully validated candidate corpus. */

import { mkdir, mkdtemp, open, readFile, rename, rm, stat } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { knowledgeIndexFingerprint } from './candidate-build.ts'
import { parseGenericKnowledgeCorpus } from './materialize.ts'
import { parseKnowledgeApplication } from './output-records.ts'
import {
  maintenanceSha256,
  renderMaintenanceJson,
  type KnowledgeApplication,
  type KnowledgeCandidateValidation,
  type KnowledgeChangeId,
} from './records.ts'

/** Immutable inputs and caller-owned source check for one apply operation. */
export interface KnowledgeApplyInput {
  readonly changeId: KnowledgeChangeId
  readonly round: number
  readonly operatorIdentity: string
  readonly corpusPath: string
  readonly baseCorpusSha256: string
  readonly candidateCorpusPath: string
  readonly candidateCorpusSha256: string
  readonly currentIndexDir: string
  readonly currentIndexFingerprint: string
  readonly candidateIndexDir: string
  readonly candidateValidation: KnowledgeCandidateValidation
  readonly comparisonReportPath: string
  readonly operationCounts: KnowledgeApplication['operationCounts']
  readonly applicationPath: string
  readonly pendingApplicationPath: string
  readonly assertCorpusClean: () => void | Promise<void>
}

async function syncDirectory(path: string): Promise<void> {
  const handle = await open(path, 'r')
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

async function writeSyncedFile(path: string, text: string, mode?: number): Promise<void> {
  const handle = await open(path, 'wx', mode ?? 0o600)
  try {
    await handle.writeFile(text, 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
}

async function publishApplication(pendingPath: string, applicationPath: string): Promise<void> {
  await rename(pendingPath, applicationPath)
  await syncDirectory(dirname(applicationPath))
}

function expectedApplication(input: KnowledgeApplyInput): KnowledgeApplication {
  return {
    formatVersion: 1,
    changeId: input.changeId,
    round: input.round,
    appliedAt: new Date().toISOString(),
    operatorIdentity: input.operatorIdentity,
    previousCorpusSha256: input.baseCorpusSha256,
    candidateCorpusSha256: input.candidateCorpusSha256,
    candidateIndexFingerprint: input.candidateValidation.candidateIndexFingerprint,
    operationCounts: input.operationCounts,
  }
}

async function loadPending(path: string): Promise<KnowledgeApplication | undefined> {
  try {
    return parseKnowledgeApplication(await readFile(path, 'utf8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

function verifyPending(pending: KnowledgeApplication, input: KnowledgeApplyInput): void {
  if (pending.changeId !== input.changeId
    || pending.round !== input.round
    || pending.operatorIdentity !== input.operatorIdentity
    || pending.previousCorpusSha256 !== input.baseCorpusSha256
    || pending.candidateCorpusSha256 !== input.candidateCorpusSha256
    || pending.candidateIndexFingerprint !== input.candidateValidation.candidateIndexFingerprint
    || pending.operationCounts.added !== input.operationCounts.added
    || pending.operationCounts.replaced !== input.operationCounts.replaced
    || pending.operationCounts.removed !== input.operationCounts.removed) {
    throw new TypeError('knowledge-maintenance: pending application belongs to different immutable inputs')
  }
}

/** Apply an exact validated corpus without committing, publishing, or changing the runtime index. */
export async function applyKnowledgeCandidate(input: KnowledgeApplyInput): Promise<KnowledgeApplication> {
  if (!input.candidateValidation.passed) {
    throw new TypeError('knowledge-maintenance: candidate validation did not pass')
  }
  if (input.candidateValidation.changeId !== input.changeId || input.candidateValidation.round !== input.round) {
    throw new TypeError('knowledge-maintenance: candidate validation identity does not match the apply request')
  }
  const [
    candidateText, comparisonReportText, currentIndexFingerprint, candidateIndexFingerprint, corpusText, corpusStat,
  ] = await Promise.all([
    readFile(input.candidateCorpusPath, 'utf8'),
    readFile(input.comparisonReportPath, 'utf8'),
    knowledgeIndexFingerprint(input.currentIndexDir),
    knowledgeIndexFingerprint(input.candidateIndexDir),
    readFile(input.corpusPath, 'utf8'),
    stat(input.corpusPath),
  ])
  if (maintenanceSha256(candidateText) !== input.candidateCorpusSha256) {
    throw new TypeError('knowledge-maintenance: candidate corpus digest changed before apply')
  }
  parseGenericKnowledgeCorpus(candidateText, input.candidateCorpusPath)
  if (maintenanceSha256(comparisonReportText) !== input.candidateValidation.comparisonReportSha256) {
    throw new TypeError('knowledge-maintenance: comparison report digest changed before apply')
  }
  if (currentIndexFingerprint !== input.currentIndexFingerprint) {
    throw new TypeError('knowledge-maintenance: current index fingerprint changed before apply')
  }
  if (candidateIndexFingerprint !== input.candidateValidation.candidateIndexFingerprint) {
    throw new TypeError('knowledge-maintenance: candidate index fingerprint changed before apply')
  }
  const corpusSha256 = maintenanceSha256(corpusText)
  const pending = await loadPending(input.pendingApplicationPath)
  if (corpusSha256 === input.candidateCorpusSha256) {
    if (pending === undefined) {
      throw new TypeError('knowledge-maintenance: source corpus already matches the candidate without a recoverable pending application')
    }
    verifyPending(pending, input)
    await publishApplication(input.pendingApplicationPath, input.applicationPath)
    return pending
  }
  if (corpusSha256 !== input.baseCorpusSha256) {
    throw new TypeError(`knowledge-maintenance: ${input.changeId} baseline corpus digest has changed`)
  }
  if (pending !== undefined) {
    throw new TypeError('knowledge-maintenance: pending application exists before the source corpus was replaced')
  }
  await input.assertCorpusClean()
  await mkdir(dirname(input.pendingApplicationPath), { recursive: true })
  const application = expectedApplication(input)
  await writeSyncedFile(input.pendingApplicationPath, renderMaintenanceJson(application))
  const sourceDirectory = dirname(input.corpusPath)
  let temporaryDirectory: string | undefined
  let corpusPublished = false
  try {
    temporaryDirectory = await mkdtemp(join(sourceDirectory, `.${basename(input.corpusPath)}-apply-`))
    const temporaryCorpusPath = join(temporaryDirectory, basename(input.corpusPath))
    await writeSyncedFile(temporaryCorpusPath, candidateText, corpusStat.mode & 0o777)
    const verifiedText = await readFile(temporaryCorpusPath, 'utf8')
    parseGenericKnowledgeCorpus(verifiedText, temporaryCorpusPath)
    /* v8 ignore next 3 -- reaching this branch requires external mutation between the awaited write and immediate read. */
    if (maintenanceSha256(verifiedText) !== input.candidateCorpusSha256) {
      throw new TypeError('knowledge-maintenance: staged source corpus digest does not match the candidate')
    }
    await rename(temporaryCorpusPath, input.corpusPath)
    corpusPublished = true
    await syncDirectory(sourceDirectory)
    await publishApplication(input.pendingApplicationPath, input.applicationPath)
  } catch (error) {
    if (!corpusPublished) await rm(input.pendingApplicationPath, { force: true })
    throw error
  } finally {
    if (temporaryDirectory !== undefined) await rm(temporaryDirectory, { recursive: true, force: true })
  }
  return application
}
