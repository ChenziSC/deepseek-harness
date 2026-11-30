/** Offline local model cache preparation using fixed HuggingFace revisions. */

import { mkdir } from 'node:fs/promises'
import { BGE_DENSE_DTYPE, BGE_DENSE_MODEL_FILE, loadDenseEncoder } from './model-runtime.ts'
import { BGE_RERANKER_DTYPE, BGE_RERANKER_MODEL_ID, BGE_RERANKER_REVISION, loadReranker } from './reranker.ts'
import { BGE_M3_MODEL_ID, BGE_M3_REVISION, loadBgeChunkTokenizer } from './tokenizer.ts'

/** Options for populating a local model cache without downloading benchmark datasets. */
export interface PrepareLocalModelsOptions {
  /** Explicit Transformers.js cache directory. */
  readonly modelCacheDir: string
  /** Whether to download Dense embedding ONNX weights in addition to the tokenizer. */
  readonly includeDense?: boolean
  /** Whether to download the cross-encoder reranker ONNX weights. */
  readonly includeReranker?: boolean
  /** Dense and tokenizer HuggingFace repository identifier. */
  readonly denseModelId?: string
  /** Immutable commit SHA for the tokenizer and Dense model. */
  readonly denseModelRevision?: string
  /** Reranker HuggingFace repository identifier. */
  readonly rerankerModelId?: string
  /** Immutable commit SHA for the reranker model. */
  readonly rerankerModelRevision?: string
}

/** Summary emitted after populating the local model cache. */
export interface PreparedLocalModels {
  readonly cacheDir: string
  readonly tokenizer: {
    readonly id: string
    readonly revision: string
  }
  readonly dense?: {
    readonly id: string
    readonly revision: string
    readonly dtype: typeof BGE_DENSE_DTYPE
    readonly modelFile: typeof BGE_DENSE_MODEL_FILE
  }
  readonly reranker?: {
    readonly id: string
    readonly revision: string
    readonly dtype: typeof BGE_RERANKER_DTYPE
  }
}

/** Injectable loaders used by keyless preparation tests. */
export interface PrepareLocalModelsDependencies {
  readonly prepareTokenizer: (cacheDir: string, modelId: string, revision: string) => Promise<void>
  readonly prepareDenseModel: (cacheDir: string, modelId: string, revision: string) => Promise<void>
  readonly prepareRerankerModel: (cacheDir: string, modelId: string, revision: string) => Promise<void>
}

async function defaultPrepareTokenizer(cacheDir: string, modelId: string, revision: string): Promise<void> {
  await loadBgeChunkTokenizer({ cacheDir, localFilesOnly: false, modelId, revision })
}

async function defaultPrepareDenseModel(cacheDir: string, modelId: string, revision: string): Promise<void> {
  const encoder = await loadDenseEncoder({ cacheDir, localFilesOnly: false, modelId, revision })
  await encoder.dispose()
}

async function defaultPrepareRerankerModel(cacheDir: string, modelId: string, revision: string): Promise<void> {
  const reranker = await loadReranker({ cacheDir, localFilesOnly: false, modelId, revision })
  await reranker.dispose()
}

const defaultDependencies: PrepareLocalModelsDependencies = {
  prepareTokenizer: defaultPrepareTokenizer,
  prepareDenseModel: defaultPrepareDenseModel,
  prepareRerankerModel: defaultPrepareRerankerModel,
}

/**
 * Populate the explicit local Transformers.js model cache for offline indexing and runtime search.
 * @param options - cache path, component selection, and immutable model revisions.
 * @param dependencies - injectable loaders for keyless tests.
 * @returns prepared model identities recorded in the local cache.
 */
export async function prepareLocalModels(
  options: PrepareLocalModelsOptions,
  dependencies: PrepareLocalModelsDependencies = defaultDependencies,
): Promise<PreparedLocalModels> {
  if (options.modelCacheDir.trim().length === 0) {
    throw new TypeError('knowledge-local: modelCacheDir must be non-empty')
  }
  const denseModelId = options.denseModelId ?? BGE_M3_MODEL_ID
  const denseModelRevision = options.denseModelRevision ?? BGE_M3_REVISION
  const rerankerModelId = options.rerankerModelId ?? BGE_RERANKER_MODEL_ID
  const rerankerModelRevision = options.rerankerModelRevision ?? BGE_RERANKER_REVISION
  const includeDense = options.includeDense ?? true
  const includeReranker = options.includeReranker ?? false

  await mkdir(options.modelCacheDir, { recursive: true })
  await dependencies.prepareTokenizer(options.modelCacheDir, denseModelId, denseModelRevision)
  if (includeDense) {
    await dependencies.prepareDenseModel(options.modelCacheDir, denseModelId, denseModelRevision)
  }
  if (includeReranker) {
    await dependencies.prepareRerankerModel(options.modelCacheDir, rerankerModelId, rerankerModelRevision)
  }

  return {
    cacheDir: options.modelCacheDir,
    tokenizer: { id: denseModelId, revision: denseModelRevision },
    ...(includeDense ? {
      dense: {
        id: denseModelId,
        revision: denseModelRevision,
        dtype: BGE_DENSE_DTYPE,
        modelFile: BGE_DENSE_MODEL_FILE,
      },
    } : {}),
    ...(includeReranker ? {
      reranker: {
        id: rerankerModelId,
        revision: rerankerModelRevision,
        dtype: BGE_RERANKER_DTYPE,
      },
    } : {}),
  }
}
