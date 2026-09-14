/** Local-provider construction and result projection for maintenance comparisons. */

import { performance } from 'node:perf_hooks'
import { Context } from '@deepseek-ai/cordis'
import type {
  KnowledgeDocumentId,
  KnowledgeHit,
  KnowledgeSearchRequest,
  KnowledgeSearchResult,
} from '@deepseek-ai/dsh-experimental-knowledge'
import type { LocalKnowledgeConfig } from '../../config.ts'
import { LocalKnowledge } from '../../index.ts'
import type { KnowledgeIndexManifest } from '../../index-format.ts'

/** One provider side retained in the ignored detailed comparison report. */
export interface KnowledgeComparisonSide {
  readonly latencyMs: number
  readonly strategy?: KnowledgeSearchResult['strategy']
  readonly documents?: readonly {
    readonly documentId: KnowledgeDocumentId
    readonly bestRank: number
    readonly score: number
    readonly title?: string
    readonly source?: string
    readonly sourceVersion?: string
    readonly validFrom?: string
    readonly validUntil?: string
    readonly supersedes?: KnowledgeDocumentId
  }[]
  readonly error?: string
}

/** Search and disposal operations owned by one independent comparison provider. */
export interface KnowledgeComparisonProvider {
  search(request: KnowledgeSearchRequest): Promise<KnowledgeSearchResult>
  dispose(): Promise<void>
}

interface KnowledgeComparisonMetadata {
  title?: string
  source?: string
  sourceVersion?: string
  validFrom?: string
  validUntil?: string
  supersedes?: KnowledgeDocumentId
}

function indexConfig(
  indexDir: string,
  manifest: KnowledgeIndexManifest,
  maxResults: number,
  modelCacheDir: string | undefined,
): LocalKnowledgeConfig {
  const denseIndexes = [
    ...(manifest.payloads.some(payload => payload.path === 'dense.f32le') ? ['exact' as const] : []),
    ...(manifest.hnsw === undefined ? [] : ['hnsw' as const]),
  ]
  const dense = manifest.dense
  return {
    indexDir,
    verifyPayloadHashes: true,
    defaultRetrieval: 'auto',
    defaultDenseIndex: 'auto',
    defaultRerank: 'off',
    allowedRetrieval: dense === undefined ? ['bm25'] : ['bm25', 'dense', 'hybrid'],
    allowedDenseIndexes: denseIndexes,
    allowedRerank: false,
    candidateCount: Math.max(50, maxResults),
    adjacentChunkCount: 0,
    ...(modelCacheDir === undefined ? {} : { modelCacheDir }),
    ...(dense === undefined
      ? {}
      : {
        denseModelId: dense.modelId,
        denseModelRevision: dense.revision,
        denseDtype: dense.dtype,
        denseModelFile: dense.modelFile,
        denseDimensions: dense.dimensions,
        denseQueryPrefix: dense.queryPrefix,
        denseMaxTokens: dense.maxTokens,
      }),
  }
}

/** Create one isolated LocalKnowledge provider for a comparison side. */
export async function createKnowledgeComparisonProvider(
  indexDir: string,
  manifest: KnowledgeIndexManifest,
  maxResults: number,
  modelCacheDir: string | undefined,
): Promise<KnowledgeComparisonProvider> {
  const context = new Context()
  try {
    await context.plugin(LocalKnowledge, indexConfig(indexDir, manifest, maxResults, modelCacheDir))
  } catch (error) {
    await context.fiber.dispose()
    throw error
  }
  return {
    search: request => context.knowledge.search(request),
    dispose: () => context.fiber.dispose(),
  }
}

function comparisonMetadata(hit: KnowledgeHit): KnowledgeComparisonMetadata {
  const metadata: KnowledgeComparisonMetadata = {}
  if (hit.title !== undefined) metadata.title = hit.title
  if (hit.source !== undefined) metadata.source = hit.source
  if (hit.sourceVersion !== undefined) metadata.sourceVersion = hit.sourceVersion
  if (hit.validFrom !== undefined) metadata.validFrom = hit.validFrom
  if (hit.validUntil !== undefined) metadata.validUntil = hit.validUntil
  if (hit.supersedes !== undefined) metadata.supersedes = hit.supersedes
  return metadata
}

function collapseDocuments(hits: readonly KnowledgeHit[]): NonNullable<KnowledgeComparisonSide['documents']> {
  const documents = new Map<string, NonNullable<KnowledgeComparisonSide['documents']>[number]>()
  for (const [index, hit] of hits.entries()) {
    if (documents.has(hit.documentId)) continue
    documents.set(hit.documentId, {
      documentId: hit.documentId,
      bestRank: index + 1,
      score: hit.score,
      ...comparisonMetadata(hit),
    })
  }
  return [...documents.values()]
}

/** Execute one request and retain either a complete result or its safe failure message. */
export async function runKnowledgeComparisonSide(
  provider: KnowledgeComparisonProvider,
  request: KnowledgeSearchRequest,
): Promise<KnowledgeComparisonSide> {
  const startedAt = performance.now()
  try {
    const result = await provider.search(request)
    return {
      latencyMs: performance.now() - startedAt,
      strategy: result.strategy,
      documents: collapseDocuments(result.hits),
    }
  } catch (error) {
    return {
      latencyMs: performance.now() - startedAt,
      /* v8 ignore next -- provider implementations reject with Error instances. */
      error: error instanceof Error ? error.message : String(error),
    }
  }
}
