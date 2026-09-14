import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildKnowledgeIndex } from '../src/index-builder.ts'
import {
  buildKnowledgeCandidate,
  knowledgeIndexFingerprint,
  loadKnowledgeCandidateBuild,
} from '../src/offline/maintenance/candidate-build.ts'
import { maintenanceSha256 } from '../src/offline/maintenance/records.ts'
import type { ChunkTokenizer } from '../src/tokenizer.ts'
import { afterEach, describe, expect, it } from 'vitest'
import { changeId, digest } from './maintenance-test-fixtures.ts'

const temporaryDirectories: string[] = []
const tokenizer: ChunkTokenizer = {
  countTokens(text) {
    return text.match(/\S+/gu)?.length ?? 0
  },
}

function vectors(texts: readonly string[]): Float32Array {
  return Float32Array.from(texts.flatMap(text => text.includes('updated') ? [0, 1] : [1, 0]))
}

async function fixture(dense = false, denseIndex: 'exact' | 'hnsw' = 'exact') {
  const root = await mkdtemp(join(tmpdir(), 'dsh-maintenance-candidate-'))
  temporaryDirectories.push(root)
  const currentCorpusPath = join(root, 'current.jsonl')
  const candidateCorpusPath = join(root, 'candidate.jsonl')
  const currentIndexDir = join(root, 'current-index')
  const outputDir = join(root, 'candidate-index')
  const reportPath = join(root, 'candidate-build.json')
  const derivedCacheDir = join(root, 'derived-cache')
  const vectorCacheDir = join(root, 'vector-cache')
  const currentCorpus = [
    JSON.stringify({ id: 'alpha', text: 'stable content', sourceVersion: 'v1' }),
    JSON.stringify({ id: 'beta', text: 'second content', sourceVersion: 'v1' }),
  ].join('\n') + '\n'
  await writeFile(currentCorpusPath, currentCorpus)
  let initialEncoded = 0
  await buildKnowledgeIndex({
    corpusPath: currentCorpusPath,
    outputDir: currentIndexDir,
    tokenizer,
    chunking: { maxTokens: 8, overlapTokens: 0 },
    derivedCacheDir,
    ...(dense
      ? {
        dense: {
          encoder: {
            embedDocuments(texts: readonly string[]) {
              initialEncoded += texts.length
              return Promise.resolve(vectors(texts))
            },
          },
          batchSize: 2,
          modelId: 'test-model',
          revision: 'a'.repeat(40),
          dtype: 'q8' as const,
          dimensions: 2,
          denseIndex,
          vectorCacheDir,
        },
      }
      : {}),
  })
  return {
    root,
    currentCorpus,
    candidateCorpusPath,
    currentIndexDir,
    outputDir,
    reportPath,
    derivedCacheDir,
    vectorCacheDir,
    initialEncoded,
  }
}

async function candidateInput(
  value: Awaited<ReturnType<typeof fixture>>,
  candidateCorpus: string,
  encoder?: { embedDocuments(texts: readonly string[]): Promise<Float32Array> },
) {
  await writeFile(value.candidateCorpusPath, candidateCorpus)
  return {
    changeId,
    round: 1,
    proposalSha256: digest('a'),
    preflightSha256: digest('b'),
    candidateCorpusPath: value.candidateCorpusPath,
    candidateCorpusSha256: maintenanceSha256(candidateCorpus),
    currentIndexDir: value.currentIndexDir,
    currentIndexFingerprint: await knowledgeIndexFingerprint(value.currentIndexDir),
    outputDir: value.outputDir,
    reportPath: value.reportPath,
    tokenizer,
    ...(encoder === undefined ? {} : { encoder }),
    embeddingBatchSize: 2,
    derivedCacheDir: value.derivedCacheDir,
    vectorCacheDir: value.vectorCacheDir,
  }
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

describe('knowledge maintenance candidate construction', () => {
  it('builds and reloads one verified BM25 candidate', async () => {
    const value = await fixture()
    const candidateCorpus = value.currentCorpus.replace('v1', 'v2')
    const input = await candidateInput(value, candidateCorpus)
    const result = await buildKnowledgeCandidate(input)

    expect(result.buildStatistics).toMatchObject({
      documentCacheHitCount: 2,
      recomputedDocumentCount: 0,
      vectorCacheHitCount: 0,
      encodedInputCount: 0,
      hnswRebuilt: false,
    })
    await expect(loadKnowledgeCandidateBuild(value.reportPath, value.outputDir)).resolves.toEqual(result)
  })

  it('reuses Dense vectors for metadata-only changes and encodes only changed content', async () => {
    const metadata = await fixture(true)
    expect(metadata.initialEncoded).toBe(2)
    let metadataEncoded = 0
    const metadataCorpus = metadata.currentCorpus.replace('"v1"', '"v2"')
    const metadataResult = await buildKnowledgeCandidate(await candidateInput(metadata, metadataCorpus, {
      embedDocuments(texts) {
        metadataEncoded += texts.length
        return Promise.resolve(vectors(texts))
      },
    }))
    expect(metadataEncoded).toBe(0)
    expect(metadataResult.buildStatistics).toMatchObject({
      documentCacheHitCount: 2,
      recomputedDocumentCount: 0,
      vectorCacheHitCount: 2,
      encodedInputCount: 0,
    })

    const content = await fixture(true)
    let contentEncoded = 0
    const contentCorpus = content.currentCorpus.replace('stable content', 'updated content')
    const contentResult = await buildKnowledgeCandidate(await candidateInput(content, contentCorpus, {
      embedDocuments(texts) {
        contentEncoded += texts.length
        return Promise.resolve(vectors(texts))
      },
    }))
    expect(contentEncoded).toBe(1)
    expect(contentResult.buildStatistics).toMatchObject({
      documentCacheHitCount: 1,
      recomputedDocumentCount: 1,
      vectorCacheHitCount: 1,
      encodedInputCount: 1,
      embeddingBatchCount: 1,
    })
  })

  it('rebuilds HNSW without requiring an exact-vector import payload', async () => {
    const value = await fixture(true, 'hnsw')
    let encoded = 0
    const result = await buildKnowledgeCandidate(await candidateInput(value, value.currentCorpus, {
      embedDocuments(texts) {
        encoded += texts.length
        return Promise.resolve(vectors(texts))
      },
    }))
    expect(encoded).toBe(0)
    expect(result.buildStatistics.hnswRebuilt).toBe(true)
  })

  it('rejects drift and removes an incomplete candidate target after a build failure', async () => {
    const value = await fixture(true)
    const candidateCorpus = value.currentCorpus.replace('stable content', 'updated content')
    const input = await candidateInput(value, candidateCorpus, {
      embedDocuments() {
        return Promise.reject(new Error('embedding stopped'))
      },
    })
    await expect(buildKnowledgeCandidate({ ...input, currentIndexFingerprint: digest('f') }))
      .rejects.toThrow('current index fingerprint has changed')
    await expect(buildKnowledgeCandidate({ ...input, candidateCorpusSha256: digest('e') }))
      .rejects.toThrow('candidate corpus digest')
    await expect(buildKnowledgeCandidate(input)).rejects.toThrow('embedding stopped')
    await expect(access(value.outputDir)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(value.reportPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('requires Dense cache inputs and detects report or index tampering', async () => {
    const value = await fixture(true)
    const input = await candidateInput(value, value.currentCorpus, {
      embedDocuments: texts => Promise.resolve(vectors(texts)),
    })
    const { encoder: ignoredEncoder, ...withoutEncoder } = input
    expect(ignoredEncoder).toBeDefined()
    await expect(buildKnowledgeCandidate(withoutEncoder)).rejects.toThrow('requires an encoder')
    const { vectorCacheDir: ignoredVectorCache, ...withoutVectorCache } = input
    expect(ignoredVectorCache).toBeDefined()
    await expect(buildKnowledgeCandidate(withoutVectorCache)).rejects.toThrow('requires vectorCacheDir')

    const result = await buildKnowledgeCandidate(input)
    await writeFile(value.reportPath, (await readFile(value.reportPath, 'utf8')).replace(
      result.candidateIndexFingerprint,
      digest('9'),
    ))
    await expect(loadKnowledgeCandidateBuild(value.reportPath, value.outputDir)).rejects.toThrow('fingerprint')

    await rm(value.reportPath)
    await mkdir(value.reportPath)
    await expect(loadKnowledgeCandidateBuild(value.reportPath, value.outputDir)).rejects.toThrow()
  })
})
