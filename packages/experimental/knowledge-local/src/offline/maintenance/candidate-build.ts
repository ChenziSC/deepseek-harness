/** Candidate-index construction that preserves the current index retrieval configuration. */

import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { DenseEncoder } from '../../model-runtime.ts'
import type { ChunkTokenizer } from '../../tokenizer.ts'
import { buildKnowledgeIndex } from '../../index-builder.ts'
import { verifyKnowledgeIndex, type KnowledgeIndexManifest } from '../../index-format.ts'
import type { DenseVectorBuildStats, KnowledgeIndexBuildStats } from '../../build/types.ts'
import {
  candidateBuildStatistics,
  digest,
  exactFields,
  maintenanceChangeId,
  maintenanceVersion,
  parseJson,
  record,
  roundNumber,
} from './record-values.ts'
import {
  maintenanceSha256,
  renderMaintenanceJson,
  type KnowledgeCandidateBuildStatistics,
  type KnowledgeChangeId,
  type VersionedMaintenanceRecord,
} from './records.ts'

/** Immutable inputs and reusable caches for one candidate index build. */
export interface KnowledgeCandidateBuildInput {
  readonly changeId: KnowledgeChangeId
  readonly round: number
  readonly proposalSha256: string
  readonly preflightSha256: string
  readonly candidateCorpusPath: string
  readonly candidateCorpusSha256: string
  readonly currentIndexDir: string
  readonly currentIndexFingerprint: string
  readonly outputDir: string
  readonly reportPath: string
  readonly tokenizer: ChunkTokenizer
  readonly encoder?: Pick<DenseEncoder, 'embedDocuments'>
  readonly embeddingBatchSize: number
  readonly derivedCacheDir?: string
  readonly vectorCacheDir?: string
}

/** Ignored-cache record for one verified candidate index build. */
export interface KnowledgeCandidateBuildResult extends VersionedMaintenanceRecord {
  readonly changeId: KnowledgeChangeId
  readonly round: number
  readonly proposalSha256: string
  readonly preflightSha256: string
  readonly candidateCorpusSha256: string
  readonly currentIndexFingerprint: string
  readonly candidateIndexFingerprint: string
  readonly buildStatistics: KnowledgeCandidateBuildStatistics
}

/** Compute the exact manifest-byte fingerprint used by maintenance records. */
export async function knowledgeIndexFingerprint(indexDir: string): Promise<string> {
  await verifyKnowledgeIndex(indexDir)
  return maintenanceSha256(await readFile(join(indexDir, 'manifest.json')))
}

/** Parse and verify one ignored candidate-build report and its index fingerprint. */
export async function loadKnowledgeCandidateBuild(
  reportPath: string,
  indexDir: string,
): Promise<KnowledgeCandidateBuildResult> {
  const subject = 'candidate build'
  const item = record(parseJson(await readFile(reportPath, 'utf8'), subject), subject)
  exactFields(item, [
    'formatVersion', 'changeId', 'round', 'proposalSha256', 'preflightSha256', 'candidateCorpusSha256',
    'currentIndexFingerprint', 'candidateIndexFingerprint', 'buildStatistics',
  ], subject)
  maintenanceVersion(item, subject)
  const result: KnowledgeCandidateBuildResult = {
    formatVersion: 1,
    changeId: maintenanceChangeId(item['changeId'], `${subject}.changeId`),
    round: roundNumber(item['round'], `${subject}.round`),
    proposalSha256: digest(item['proposalSha256'], `${subject}.proposalSha256`),
    preflightSha256: digest(item['preflightSha256'], `${subject}.preflightSha256`),
    candidateCorpusSha256: digest(item['candidateCorpusSha256'], `${subject}.candidateCorpusSha256`),
    currentIndexFingerprint: digest(item['currentIndexFingerprint'], `${subject}.currentIndexFingerprint`),
    candidateIndexFingerprint: digest(item['candidateIndexFingerprint'], `${subject}.candidateIndexFingerprint`),
    buildStatistics: candidateBuildStatistics(item['buildStatistics'], `${subject}.buildStatistics`),
  }
  if (await knowledgeIndexFingerprint(indexDir) !== result.candidateIndexFingerprint) {
    throw new TypeError('knowledge-maintenance: candidate index fingerprint does not match its build report')
  }
  return result
}

function projectBuildStatistics(
  manifest: KnowledgeIndexManifest,
  documentStats: KnowledgeIndexBuildStats,
  vectorStats: DenseVectorBuildStats | undefined,
): KnowledgeCandidateBuildStatistics {
  return {
    documentCacheHitCount: documentStats.cacheHitDocumentCount,
    recomputedDocumentCount: documentStats.recomputedDocumentCount,
    reusedChunkCount: documentStats.reusedChunkCount,
    newChunkCount: documentStats.newChunkCount,
    vectorCacheHitCount: vectorStats?.cacheHitCount ?? 0,
    encodedInputCount: vectorStats?.encodedInputCount ?? 0,
    embeddingBatchCount: vectorStats?.embeddingBatchCount ?? 0,
    hnswRebuilt: manifest.hnsw !== undefined,
  }
}

/** Build and verify a complete candidate index while reusing configured content-addressed caches. */
export async function buildKnowledgeCandidate(
  input: KnowledgeCandidateBuildInput,
): Promise<KnowledgeCandidateBuildResult> {
  const current = await verifyKnowledgeIndex(input.currentIndexDir)
  if (await knowledgeIndexFingerprint(input.currentIndexDir) !== input.currentIndexFingerprint) {
    throw new TypeError('knowledge-maintenance: current index fingerprint has changed')
  }
  const candidateCorpusText = await readFile(input.candidateCorpusPath, 'utf8')
  if (maintenanceSha256(candidateCorpusText) !== input.candidateCorpusSha256) {
    throw new TypeError('knowledge-maintenance: candidate corpus digest does not match the approved preflight')
  }
  if (current.dense !== undefined && input.encoder === undefined) {
    throw new TypeError('knowledge-maintenance: Dense candidate build requires an encoder')
  }
  if (current.dense !== undefined && input.vectorCacheDir === undefined) {
    throw new TypeError('knowledge-maintenance: Dense candidate build requires vectorCacheDir')
  }
  let documentStats: KnowledgeIndexBuildStats | undefined
  let vectorStats: DenseVectorBuildStats | undefined
  await rm(input.outputDir, { recursive: true, force: true })
  let manifest: KnowledgeIndexManifest
  try {
    manifest = await buildKnowledgeIndex({
      corpusPath: input.candidateCorpusPath,
      corpusSource: input.candidateCorpusPath,
      corpusFormat: 'generic',
      outputDir: input.outputDir,
      tokenizer: input.tokenizer,
      analyzer: current.bm25.analyzer,
      tokenizerModelId: current.chunking.tokenizerModelId,
      tokenizerRevision: current.chunking.tokenizerRevision,
      chunking: {
        maxTokens: current.chunking.maxTokens,
        overlapTokens: current.chunking.overlapTokens,
        strategy: current.chunking.strategy,
      },
      ...(input.derivedCacheDir === undefined ? {} : { derivedCacheDir: input.derivedCacheDir }),
      onBuildStats(stats) {
        documentStats = stats
      },
      ...(current.dense === undefined
        ? {}
        : {
          dense: {
            encoder: input.encoder as Pick<DenseEncoder, 'embedDocuments'>,
            batchSize: input.embeddingBatchSize,
            modelId: current.dense.modelId,
            revision: current.dense.revision,
            dtype: current.dense.dtype,
            modelFile: current.dense.modelFile,
            dimensions: current.dense.dimensions,
            maxTokens: current.dense.maxTokens,
            queryPrefix: current.dense.queryPrefix,
            denseIndex: current.dense.resolvedIndex,
            exactScanMaxElements: current.dense.exactScanMaxElements,
            ...(current.hnsw === undefined
              ? {}
              : { connectivity: current.hnsw.connectivity, expansionAdd: current.hnsw.expansionAdd }),
            vectorCacheDir: input.vectorCacheDir as string,
            ...(current.payloads.some(payload => payload.path === 'dense.f32le')
              ? { importVectorsFrom: input.currentIndexDir }
              : {}),
            onVectorBuildStats(stats: DenseVectorBuildStats) {
              vectorStats = stats
            },
          },
        }),
    })
  } catch (error) {
    await rm(input.outputDir, { recursive: true, force: true })
    throw error
  }
  /* v8 ignore next -- buildKnowledgeIndex invokes onBuildStats on every successful build. */
  if (documentStats === undefined) throw new TypeError('knowledge-maintenance: candidate build did not report document statistics')
  const verified = await verifyKnowledgeIndex(input.outputDir)
  /* v8 ignore next 3 -- buildKnowledgeIndex records the exact corpus bytes read above in its verified manifest. */
  if (verified.corpus.sha256 !== input.candidateCorpusSha256) {
    throw new TypeError('knowledge-maintenance: candidate index corpus digest does not match the candidate corpus')
  }
  const candidateIndexFingerprint = await knowledgeIndexFingerprint(input.outputDir)
  const result = {
    formatVersion: 1 as const,
    changeId: input.changeId,
    round: input.round,
    proposalSha256: input.proposalSha256,
    preflightSha256: input.preflightSha256,
    candidateCorpusSha256: input.candidateCorpusSha256,
    currentIndexFingerprint: input.currentIndexFingerprint,
    candidateIndexFingerprint,
    buildStatistics: projectBuildStatistics(manifest, documentStats, vectorStats),
  }
  await writeFile(input.reportPath, renderMaintenanceJson(result), { flag: 'wx' })
  return result
}
