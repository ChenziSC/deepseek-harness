import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { KnowledgeDocumentId } from '@deepseek-ai/dsh-experimental-knowledge'
import { afterEach, describe, expect, it, vi } from 'vitest'

const providers = vi.hoisted(() => ({
  create: vi.fn(),
  run: vi.fn(),
}))

vi.mock('../src/offline/maintenance/comparison-provider.ts', () => ({
  createKnowledgeComparisonProvider: providers.create,
  runKnowledgeComparisonSide: providers.run,
}))

import { buildKnowledgeIndex } from '../src/index-builder.ts'
import { knowledgeIndexFingerprint } from '../src/offline/maintenance/candidate-build.ts'
import { compareKnowledgeCandidate } from '../src/offline/maintenance/compare.ts'
import { maintenanceSha256, type KnowledgeValidationCase } from '../src/offline/maintenance/records.ts'
import { changeId, digest } from './maintenance-test-fixtures.ts'

const temporaryDirectories: string[] = []
const tokenizer = { countTokens: (text: string) => text.match(/\S+/gu)?.length ?? 0 }

afterEach(async () => {
  vi.clearAllMocks()
  await Promise.all(temporaryDirectories.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

describe('comparison provider setup failure', () => {
  it('disposes the current provider when candidate setup fails', async () => {
    const root = await mkdtemp(join(tmpdir(), 'knowledge-comparison-provider-failure-'))
    temporaryDirectories.push(root)
    const currentIndexDir = join(root, 'current')
    const candidateIndexDir = join(root, 'candidate')
    const candidateCorpusPath = join(root, 'candidate.jsonl')
    const corpus = '{"id":"doc","text":"content"}\n'
    await writeFile(candidateCorpusPath, corpus)
    await Promise.all([
      buildKnowledgeIndex({ corpusText: corpus, outputDir: currentIndexDir, tokenizer, chunking: { maxTokens: 8, overlapTokens: 0 } }),
      buildKnowledgeIndex({ corpusText: corpus, outputDir: candidateIndexDir, tokenizer, chunking: { maxTokens: 8, overlapTokens: 0 } }),
    ])
    const dispose = vi.fn(() => Promise.resolve())
    providers.create.mockResolvedValueOnce({ search: vi.fn(), dispose }).mockRejectedValueOnce(new Error('candidate setup failed'))
    const validationCase: KnowledgeValidationCase = {
      formatVersion: 1,
      caseId: 'target' as KnowledgeValidationCase['caseId'],
      category: 'target',
      query: 'content',
      maxResults: 1,
      requiredDocumentIds: [KnowledgeDocumentId('doc')],
    }
    await expect(compareKnowledgeCandidate({
      changeId,
      round: 1,
      proposalSha256: digest('1'),
      decisionSha256: digest('2'),
      validationCasesSha256: digest('3'),
      candidateCorpusPath,
      candidateCorpusSha256: maintenanceSha256(corpus),
      currentIndexDir,
      currentIndexFingerprint: await knowledgeIndexFingerprint(currentIndexDir),
      candidateIndexDir,
      candidateIndexFingerprint: await knowledgeIndexFingerprint(candidateIndexDir),
      cases: [validationCase],
      targetMaxRank: 5,
      maxRecall10Regression: 0.01,
      maxNdcg10Regression: 0.01,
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
      comparisonReportPath: join(root, 'comparison.json'),
      comparisonReportRelativePath: 'comparison.json',
    })).rejects.toThrow('candidate setup failed')
    expect(dispose).toHaveBeenCalledOnce()
  })
})
