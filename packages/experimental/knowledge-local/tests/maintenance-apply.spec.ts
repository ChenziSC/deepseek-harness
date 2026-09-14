import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildKnowledgeIndex } from '../src/index-builder.ts'
import { applyKnowledgeCandidate } from '../src/offline/maintenance/apply.ts'
import { knowledgeIndexFingerprint } from '../src/offline/maintenance/candidate-build.ts'
import {
  maintenanceSha256,
  renderMaintenanceJson,
  type KnowledgeApplication,
  type KnowledgeCandidateValidation,
} from '../src/offline/maintenance/records.ts'
import type { ChunkTokenizer } from '../src/tokenizer.ts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { changeId, digest } from './maintenance-test-fixtures.ts'

const temporaryDirectories: string[] = []
const tokenizer: ChunkTokenizer = { countTokens: text => text.match(/\S+/gu)?.length ?? 0 }

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-maintenance-apply-'))
  temporaryDirectories.push(root)
  const sourceDir = join(root, 'source')
  const corpusPath = join(sourceDir, 'corpus.jsonl')
  const candidateCorpusPath = join(root, 'candidate.jsonl')
  const currentIndexDir = join(root, 'current-index')
  const candidateIndexDir = join(root, 'candidate-index')
  const comparisonReportPath = join(root, 'comparison.json')
  const applicationPath = join(root, 'application.json')
  const pendingApplicationPath = join(root, 'cache', 'application.pending.json')
  const baseCorpus = '{"id":"policy","text":"old policy"}\n'
  const candidateCorpus = '{"id":"policy","text":"new policy"}\n'
  const comparisonReport = '{"passed":true}\n'
  await mkdir(sourceDir)
  await Promise.all([
    writeFile(corpusPath, baseCorpus),
    writeFile(candidateCorpusPath, candidateCorpus),
    writeFile(comparisonReportPath, comparisonReport),
    buildKnowledgeIndex({
      corpusText: baseCorpus, outputDir: currentIndexDir, tokenizer, chunking: { maxTokens: 8, overlapTokens: 0 },
    }),
    buildKnowledgeIndex({
      corpusText: candidateCorpus, outputDir: candidateIndexDir, tokenizer, chunking: { maxTokens: 8, overlapTokens: 0 },
    }),
  ])
  const currentIndexFingerprint = await knowledgeIndexFingerprint(currentIndexDir)
  const candidateIndexFingerprint = await knowledgeIndexFingerprint(candidateIndexDir)
  const candidateValidation: KnowledgeCandidateValidation = {
    formatVersion: 1,
    changeId,
    round: 1,
    proposalSha256: digest('a'),
    decisionSha256: digest('b'),
    validationCasesSha256: digest('c'),
    candidateCorpusSha256: maintenanceSha256(candidateCorpus),
    currentIndexFingerprint,
    candidateIndexFingerprint,
    comparisonReportPath: 'comparison.json',
    comparisonReportSha256: maintenanceSha256(comparisonReport),
    passed: true,
    targetFailures: [],
    forbiddenFailures: [],
    temporalFailures: [],
    criticalRegressionFailures: [],
    currentMetrics: { queryCount: 1, recall10: 1, mrr10: 1, ndcg10: 1, success10: 1 },
    candidateMetrics: { queryCount: 1, recall10: 1, mrr10: 1, ndcg10: 1, success10: 1 },
    buildStatistics: {
      documentCacheHitCount: 1,
      recomputedDocumentCount: 0,
      reusedChunkCount: 1,
      newChunkCount: 0,
      vectorCacheHitCount: 0,
      encodedInputCount: 0,
      embeddingBatchCount: 0,
      hnswRebuilt: false,
    },
  }
  const assertCorpusClean = vi.fn(() => Promise.resolve())
  return {
    root,
    sourceDir,
    corpusPath,
    candidateCorpusPath,
    currentIndexDir,
    candidateIndexDir,
    comparisonReportPath,
    applicationPath,
    pendingApplicationPath,
    baseCorpus,
    candidateCorpus,
    currentIndexFingerprint,
    candidateValidation,
    assertCorpusClean,
  }
}

function input(value: Awaited<ReturnType<typeof fixture>>) {
  return {
    changeId,
    round: 1,
    operatorIdentity: 'operator',
    corpusPath: value.corpusPath,
    baseCorpusSha256: maintenanceSha256(value.baseCorpus),
    candidateCorpusPath: value.candidateCorpusPath,
    candidateCorpusSha256: maintenanceSha256(value.candidateCorpus),
    currentIndexDir: value.currentIndexDir,
    currentIndexFingerprint: value.currentIndexFingerprint,
    candidateIndexDir: value.candidateIndexDir,
    candidateValidation: value.candidateValidation,
    comparisonReportPath: value.comparisonReportPath,
    operationCounts: { added: 0, replaced: 1, removed: 0 },
    applicationPath: value.applicationPath,
    pendingApplicationPath: value.pendingApplicationPath,
    assertCorpusClean: value.assertCorpusClean,
  }
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

describe('knowledge maintenance apply', () => {
  it('atomically publishes the exact candidate and application record', async () => {
    const value = await fixture()
    const application = await applyKnowledgeCandidate(input(value))

    expect(await readFile(value.corpusPath, 'utf8')).toBe(value.candidateCorpus)
    expect(JSON.parse(await readFile(value.applicationPath, 'utf8'))).toEqual(application)
    expect(value.assertCorpusClean).toHaveBeenCalledOnce()
    await expect(access(value.pendingApplicationPath)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('recovers a completed corpus rename only when the pending record matches', async () => {
    const value = await fixture()
    const options = input(value)
    const pending: KnowledgeApplication = {
      formatVersion: 1,
      changeId,
      round: 1,
      appliedAt: '2026-09-11T12:00:00.000Z',
      operatorIdentity: 'operator',
      previousCorpusSha256: options.baseCorpusSha256,
      candidateCorpusSha256: options.candidateCorpusSha256,
      candidateIndexFingerprint: value.candidateValidation.candidateIndexFingerprint,
      operationCounts: options.operationCounts,
    }
    await writeFile(value.corpusPath, value.candidateCorpus)
    await mkdir(join(value.root, 'cache'))
    await writeFile(value.pendingApplicationPath, renderMaintenanceJson(pending))

    await expect(applyKnowledgeCandidate(options)).resolves.toEqual(pending)
    expect(value.assertCorpusClean).not.toHaveBeenCalled()
    expect(JSON.parse(await readFile(value.applicationPath, 'utf8'))).toEqual(pending)
  })

  it('preserves the source on validation, baseline, comparison, and cleanliness failures', async () => {
    const invalid = await fixture()
    await expect(applyKnowledgeCandidate({
      ...input(invalid), candidateValidation: { ...invalid.candidateValidation, passed: false },
    })).rejects.toThrow('did not pass')
    expect(await readFile(invalid.corpusPath, 'utf8')).toBe(invalid.baseCorpus)

    const drifted = await fixture()
    await writeFile(drifted.corpusPath, '{"id":"policy","text":"other"}\n')
    await expect(applyKnowledgeCandidate(input(drifted))).rejects.toThrow('baseline corpus digest has changed')
    expect(await readFile(drifted.corpusPath, 'utf8')).toContain('other')

    const report = await fixture()
    await writeFile(report.comparisonReportPath, 'changed\n')
    await expect(applyKnowledgeCandidate(input(report))).rejects.toThrow('comparison report digest')
    expect(await readFile(report.corpusPath, 'utf8')).toBe(report.baseCorpus)

    const dirty = await fixture()
    dirty.assertCorpusClean.mockRejectedValueOnce(new Error('dirty source'))
    await expect(applyKnowledgeCandidate(input(dirty))).rejects.toThrow('dirty source')
    expect(await readFile(dirty.corpusPath, 'utf8')).toBe(dirty.baseCorpus)
  })

  it('rejects identity, corpus, and index drift before replacing the source', async () => {
    const identity = await fixture()
    await expect(applyKnowledgeCandidate({
      ...input(identity),
      candidateValidation: { ...identity.candidateValidation, round: 2 },
    })).rejects.toThrow('validation identity')

    const candidate = await fixture()
    await writeFile(candidate.candidateCorpusPath, `${candidate.candidateCorpus} `)
    await expect(applyKnowledgeCandidate(input(candidate))).rejects.toThrow('candidate corpus digest')

    const current = await fixture()
    await expect(applyKnowledgeCandidate({ ...input(current), currentIndexFingerprint: digest('1') }))
      .rejects.toThrow('current index fingerprint')

    const candidateIndex = await fixture()
    await expect(applyKnowledgeCandidate({
      ...input(candidateIndex),
      candidateValidation: { ...candidateIndex.candidateValidation, candidateIndexFingerprint: digest('2') },
    })).rejects.toThrow('candidate index fingerprint')
  })

  it('rejects missing, unreadable, stale, and premature pending applications', async () => {
    const missing = await fixture()
    await writeFile(missing.corpusPath, missing.candidateCorpus)
    await expect(applyKnowledgeCandidate(input(missing))).rejects.toThrow('without a recoverable pending')

    const unreadable = await fixture()
    await mkdir(unreadable.pendingApplicationPath, { recursive: true })
    await expect(applyKnowledgeCandidate(input(unreadable))).rejects.toThrow()

    const stale = await fixture()
    const staleInput = input(stale)
    const pending: KnowledgeApplication = {
      formatVersion: 1,
      changeId,
      round: 1,
      appliedAt: '2026-09-11T12:00:00.000Z',
      operatorIdentity: 'other',
      previousCorpusSha256: staleInput.baseCorpusSha256,
      candidateCorpusSha256: staleInput.candidateCorpusSha256,
      candidateIndexFingerprint: stale.candidateValidation.candidateIndexFingerprint,
      operationCounts: staleInput.operationCounts,
    }
    await writeFile(stale.corpusPath, stale.candidateCorpus)
    await mkdir(join(stale.root, 'cache'))
    await writeFile(stale.pendingApplicationPath, renderMaintenanceJson(pending))
    await expect(applyKnowledgeCandidate(staleInput)).rejects.toThrow('different immutable inputs')

    const premature = await fixture()
    const prematureInput = input(premature)
    await mkdir(join(premature.root, 'cache'))
    const prematurePending: KnowledgeApplication = {
      ...pending,
      operatorIdentity: prematureInput.operatorIdentity,
    }
    await writeFile(premature.pendingApplicationPath, renderMaintenanceJson(prematurePending))
    await expect(applyKnowledgeCandidate(prematureInput)).rejects.toThrow('exists before the source corpus')
  })

  it('retains a pending record after source publication and removes it before publication', async () => {
    const published = await fixture()
    await mkdir(published.applicationPath)
    await expect(applyKnowledgeCandidate(input(published))).rejects.toThrow()
    expect(await readFile(published.corpusPath, 'utf8')).toBe(published.candidateCorpus)
    expect(JSON.parse(await readFile(published.pendingApplicationPath, 'utf8'))).toMatchObject({ changeId })

    const notPublished = await fixture()
    const notPublishedInput = input(notPublished)
    notPublished.assertCorpusClean.mockImplementationOnce(async () => {
      await rm(notPublished.sourceDir, { recursive: true, force: true })
    })
    await expect(applyKnowledgeCandidate(notPublishedInput)).rejects.toThrow()
    await expect(access(notPublished.pendingApplicationPath)).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
