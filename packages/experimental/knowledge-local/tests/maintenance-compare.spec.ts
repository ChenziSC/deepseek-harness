import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { KnowledgeDocumentId } from '@deepseek-ai/dsh-experimental-knowledge'
import { buildKnowledgeIndex } from '../src/index-builder.ts'
import { knowledgeIndexFingerprint } from '../src/offline/maintenance/candidate-build.ts'
import { compareKnowledgeCandidate } from '../src/offline/maintenance/compare.ts'
import { maintenanceSha256, type KnowledgeValidationCase } from '../src/offline/maintenance/records.ts'
import type { ChunkTokenizer } from '../src/tokenizer.ts'
import { afterEach, describe, expect, it } from 'vitest'
import { changeId, digest } from './maintenance-test-fixtures.ts'

const temporaryDirectories: string[] = []
const tokenizer: ChunkTokenizer = {
  countTokens(text) {
    return text.match(/\S+/gu)?.length ?? 0
  },
}

const buildStatistics = {
  documentCacheHitCount: 3,
  recomputedDocumentCount: 0,
  reusedChunkCount: 3,
  newChunkCount: 0,
  vectorCacheHitCount: 0,
  encodedInputCount: 0,
  embeddingBatchCount: 0,
  hnswRebuilt: false,
} as const

function validationCase(
  caseId: string,
  category: KnowledgeValidationCase['category'],
  query: string,
  fields: Partial<KnowledgeValidationCase>,
): KnowledgeValidationCase {
  return {
    formatVersion: 1,
    caseId: caseId as KnowledgeValidationCase['caseId'],
    category,
    query,
    maxResults: 10,
    ...fields,
  }
}

async function fixture(candidateDocuments?: readonly Record<string, unknown>[]) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-maintenance-compare-'))
  temporaryDirectories.push(root)
  const currentIndexDir = join(root, 'current-index')
  const candidateIndexDir = join(root, 'candidate-index')
  const candidateCorpusPath = join(root, 'candidate.jsonl')
  const reportPath = join(root, 'comparison.json')
  const current = [
    { id: 'policy-old', text: 'legacy policy orchid' },
    { id: 'stable', text: 'stable regression basalt' },
  ]
  const candidate = candidateDocuments ?? [
    { id: 'policy-old', text: 'legacy policy orchid', validUntil: '2026-01-01T00:00:00.000Z' },
    { id: 'policy-new', text: 'current policy orchid', sourceVersion: 'v2', validFrom: '2026-01-01T00:00:00.000Z', supersedes: 'policy-old' },
    { id: 'stable', text: 'stable regression basalt' },
  ]
  const currentCorpus = `${current.map(document => JSON.stringify(document)).join('\n')}\n`
  const candidateCorpus = `${candidate.map(document => JSON.stringify(document)).join('\n')}\n`
  await writeFile(candidateCorpusPath, candidateCorpus)
  await Promise.all([
    buildKnowledgeIndex({
      corpusText: currentCorpus, outputDir: currentIndexDir, tokenizer, chunking: { maxTokens: 16, overlapTokens: 0 },
    }),
    buildKnowledgeIndex({
      corpusText: candidateCorpus, outputDir: candidateIndexDir, tokenizer, chunking: { maxTokens: 16, overlapTokens: 0 },
    }),
  ])
  const cases = [
    validationCase('new-target', 'target', 'current policy orchid', {
      asOf: '2027-01-01T00:00:00.000Z',
      requiredDocumentIds: [KnowledgeDocumentId('policy-new')],
      maxRequiredRank: 2,
    }),
    validationCase('old-forbidden', 'forbidden', 'legacy policy orchid', {
      asOf: '2027-01-01T00:00:00.000Z',
      forbiddenDocumentIds: [KnowledgeDocumentId('policy-old')],
    }),
    validationCase('historical', 'temporal', 'legacy policy orchid', {
      asOf: '2025-01-01T00:00:00.000Z',
      requiredDocumentIds: [KnowledgeDocumentId('policy-old')],
      forbiddenDocumentIds: [KnowledgeDocumentId('policy-new')],
    }),
    validationCase('stable-regression', 'regression', 'stable regression basalt', {
      requiredDocumentIds: [KnowledgeDocumentId('stable')],
      maxRequiredRank: 5,
    }),
  ]
  return {
    root,
    currentIndexDir,
    candidateIndexDir,
    candidateCorpusPath,
    candidateCorpus,
    reportPath,
    cases,
  }
}

async function input(value: Awaited<ReturnType<typeof fixture>>) {
  return {
    changeId,
    round: 1,
    proposalSha256: digest('a'),
    decisionSha256: digest('b'),
    validationCasesSha256: digest('c'),
    candidateCorpusPath: value.candidateCorpusPath,
    candidateCorpusSha256: maintenanceSha256(value.candidateCorpus),
    currentIndexDir: value.currentIndexDir,
    currentIndexFingerprint: await knowledgeIndexFingerprint(value.currentIndexDir),
    candidateIndexDir: value.candidateIndexDir,
    candidateIndexFingerprint: await knowledgeIndexFingerprint(value.candidateIndexDir),
    cases: value.cases,
    targetMaxRank: 5,
    maxRecall10Regression: 0.01,
    maxNdcg10Regression: 0.01,
    buildStatistics,
    comparisonReportPath: value.reportPath,
    comparisonReportRelativePath: 'kc-20260911-policy-refresh/rounds/001/comparison.json',
  }
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

describe('knowledge maintenance Current/Candidate comparison', () => {
  it('passes target, forbidden, temporal, and fixed regression cases', async () => {
    const value = await fixture()
    const result = await compareKnowledgeCandidate(await input(value))

    expect(result).toMatchObject({
      passed: true,
      targetFailures: [],
      forbiddenFailures: [],
      temporalFailures: [],
      criticalRegressionFailures: [],
      currentMetrics: { queryCount: 1, recall10: 1, mrr10: 1, ndcg10: 1, success10: 1 },
      candidateMetrics: { queryCount: 1, recall10: 1, mrr10: 1, ndcg10: 1, success10: 1 },
    })
    expect(result.comparisonReportSha256).toBe(maintenanceSha256(await readFile(value.reportPath, 'utf8')))
    const report = JSON.parse(await readFile(value.reportPath, 'utf8')) as {
      cases: Array<{ candidate: { documents: unknown[] } }>
    }
    expect(report.cases[0]).toMatchObject({
      caseId: 'new-target',
      candidate: { documents: [{ documentId: 'policy-new', sourceVersion: 'v2' }] },
    })
  })

  it('blocks a critical regression and unexpected Dense encoding for metadata-only builds', async () => {
    const value = await fixture([
      { id: 'policy-old', text: 'legacy policy orchid', validUntil: '2026-01-01T00:00:00.000Z' },
      { id: 'policy-new', text: 'current policy orchid', validFrom: '2026-01-01T00:00:00.000Z' },
      { id: 'stable', text: 'unrelated replacement' },
    ])
    const regression = await compareKnowledgeCandidate(await input(value))
    expect(regression.passed).toBe(false)
    expect(regression.criticalRegressionFailures).toEqual(['stable-regression'])

    const metadataValue = await fixture()
    const metadataInput = await input(metadataValue)
    const metadata = await compareKnowledgeCandidate({
      ...metadataInput,
      buildStatistics: { ...buildStatistics, encodedInputCount: 1, embeddingBatchCount: 1 },
    })
    expect(metadata.passed).toBe(false)
  })

  it('uses aggregate metrics for regression cases without an explicit rank requirement', async () => {
    const value = await fixture()
    const base = await input(value)
    const result = await compareKnowledgeCandidate({
      ...base,
      cases: [validationCase('aggregate-regression', 'regression', 'absent words', {
        requiredDocumentIds: [KnowledgeDocumentId('stable')],
      })],
    })

    expect(result).toMatchObject({
      passed: true,
      criticalRegressionFailures: [],
      currentMetrics: { recall10: 0, ndcg10: 0 },
      candidateMetrics: { recall10: 0, ndcg10: 0 },
    })
  })

  it('writes a detailed report but no validation result when a provider fails', async () => {
    const value = await fixture()
    const base = await input(value)
    const cases = [validationCase('dense-case', 'target', 'policy', {
      strategy: { retrieval: 'dense', denseIndex: 'exact', rerank: 'off' },
      requiredDocumentIds: [KnowledgeDocumentId('policy-new')],
    })]
    await expect(compareKnowledgeCandidate({ ...base, cases })).rejects.toThrow('provider failed comparison case dense-case')
    const report = JSON.parse(await readFile(value.reportPath, 'utf8')) as {
      cases: Array<{ caseId: string; current: { error?: string }; candidate: { error?: string } }>
    }
    expect(report.cases[0]?.caseId).toBe('dense-case')
    expect(report.cases[0]?.current.error).toEqual(expect.any(String))
    expect(report.cases[0]?.candidate.error).toEqual(expect.any(String))
  })

  it('rejects unsupported agent, reranker, duplicate, digest, and index inputs', async () => {
    const value = await fixture()
    const base = await input(value)
    const agent = validationCase('agent-case', 'agent', 'policy', {})
    await expect(compareKnowledgeCandidate({ ...base, cases: [agent] })).rejects.toThrow('Skill scenario runner')
    const rerank = validationCase('rerank-case', 'target', 'policy', { strategy: { rerank: 'on' } })
    await expect(compareKnowledgeCandidate({ ...base, cases: [rerank] })).rejects.toThrow('reranking')
    const repeated = value.cases[0] as KnowledgeValidationCase
    await expect(compareKnowledgeCandidate({ ...base, cases: [repeated, repeated] }))
      .rejects.toThrow('duplicate validation case')
    await expect(compareKnowledgeCandidate({ ...base, candidateCorpusSha256: digest('f') })).rejects.toThrow('corpus digest')
    await expect(compareKnowledgeCandidate({ ...base, currentIndexFingerprint: digest('e') })).rejects.toThrow('current index fingerprint')
    await expect(compareKnowledgeCandidate({ ...base, candidateIndexFingerprint: digest('e') })).rejects.toThrow('candidate index fingerprint')
    await expect(compareKnowledgeCandidate({ ...base, cases: [] })).rejects.toThrow('at least one validation case')
  })

  it('reports target, forbidden, temporal, metadata, and missing-corpus failures', async () => {
    const value = await fixture()
    const base = await input(value)
    const cases = [
      validationCase('target-fail', 'target', 'absent words', {
        requiredDocumentIds: [KnowledgeDocumentId('policy-new')],
      }),
      validationCase('forbidden-fail', 'forbidden', 'stable regression basalt', {
        forbiddenDocumentIds: [KnowledgeDocumentId('stable')],
      }),
      validationCase('temporal-fail', 'temporal', 'current policy orchid', {
        asOf: '2027-01-01T00:00:00.000Z',
        forbiddenDocumentIds: [KnowledgeDocumentId('policy-new')],
      }),
    ]
    const failed = await compareKnowledgeCandidate({ ...base, cases })
    expect(failed).toMatchObject({
      passed: false,
      targetFailures: ['target-fail'],
      forbiddenFailures: ['forbidden-fail'],
      temporalFailures: ['temporal-fail'],
      currentMetrics: { queryCount: 0 },
    })

    const mismatchedCorpus = `${JSON.stringify({ id: 'policy-new', text: 'current policy orchid', sourceVersion: 'wrong' })}\n`
    await writeFile(value.candidateCorpusPath, mismatchedCorpus)
    const metadata = await compareKnowledgeCandidate({
      ...base,
      candidateCorpusSha256: maintenanceSha256(mismatchedCorpus),
      cases: [
        validationCase('metadata-fail', 'target', 'current policy orchid', {
          requiredDocumentIds: [KnowledgeDocumentId('policy-new')],
        }),
        validationCase('missing-corpus', 'target', 'stable regression basalt', {
          requiredDocumentIds: [KnowledgeDocumentId('stable')],
        }),
      ],
    })
    expect(metadata.targetFailures).toEqual(['metadata-fail', 'missing-corpus'])
    const report = await readFile(value.reportPath, 'utf8')
    expect(report).toContain('does not match the corpus')
    expect(report).toContain('absent from the candidate corpus')
  })

  it('rejects regression cases without relevance and retrieval-configuration drift', async () => {
    const value = await fixture()
    const base = await input(value)
    await expect(compareKnowledgeCandidate({
      ...base,
      cases: [validationCase('bad-regression', 'regression', 'stable', {})],
    })).rejects.toThrow('requires requiredDocumentIds')

    await rm(value.candidateIndexDir, { recursive: true, force: true })
    await buildKnowledgeIndex({
      corpusText: value.candidateCorpus,
      outputDir: value.candidateIndexDir,
      tokenizer,
      chunking: { maxTokens: 8, overlapTokens: 0 },
    })
    await expect(compareKnowledgeCandidate({
      ...base,
      candidateIndexFingerprint: await knowledgeIndexFingerprint(value.candidateIndexDir),
    })).rejects.toThrow('retrieval configuration differs')
  })
})
