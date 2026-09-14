import {
  KnowledgeChunkId,
  KnowledgeDocumentId,
  type KnowledgeSearchResult,
} from '@deepseek-ai/dsh-experimental-knowledge'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LocalKnowledgeConfig } from '../src/config.ts'
import type { KnowledgeIndexManifest } from '../src/index-format.ts'
import {
  createKnowledgeComparisonProvider,
  runKnowledgeComparisonSide,
  type KnowledgeComparisonProvider,
} from '../src/offline/maintenance/comparison-provider.ts'

const cordis = vi.hoisted(() => ({
  plugin: vi.fn(),
  dispose: vi.fn(() => Promise.resolve()),
}))

vi.mock('@deepseek-ai/cordis', async importOriginal => ({
  ...await importOriginal<typeof import('@deepseek-ai/cordis')>(),
  Context: class {
    readonly fiber = { dispose: cordis.dispose }
    readonly knowledge = { search: vi.fn() }
    readonly plugin = cordis.plugin
  },
}))
vi.mock('../src/index.ts', () => ({ LocalKnowledge: class MockLocalKnowledge { readonly marker = true } }))

afterEach(() => {
  vi.clearAllMocks()
})

function manifest(dense: boolean): KnowledgeIndexManifest {
  return {
    payloads: dense ? [{ path: 'dense.f32le' }] : [],
    ...(dense
      ? {
        dense: {
          modelId: 'model',
          revision: 'a'.repeat(40),
          dtype: 'q8',
          modelFile: 'model.onnx',
          pooling: 'cls',
          normalized: true,
          dimensions: 2,
          maxTokens: 128,
          queryPrefix: 'query: ',
          exactScanMaxElements: 100,
          resolvedIndex: 'hnsw',
          autoDenseIndex: 'hnsw',
        },
        hnsw: { connectivity: 16, expansionAdd: 200 },
      }
      : {}),
  } as unknown as KnowledgeIndexManifest
}

describe('knowledge comparison provider adapter', () => {
  it('projects dense and BM25 manifests into isolated provider configurations', async () => {
    const configs: LocalKnowledgeConfig[] = []
    cordis.plugin.mockImplementation((_plugin, config) => {
      configs.push(config as LocalKnowledgeConfig)
      return Promise.resolve(undefined as never)
    })
    const bm25 = await createKnowledgeComparisonProvider('/bm25', manifest(false), 5, undefined)
    const dense = await createKnowledgeComparisonProvider('/dense', manifest(true), 80, '/models')
    expect(configs).toEqual([
      expect.objectContaining({
        indexDir: '/bm25', allowedRetrieval: ['bm25'], allowedDenseIndexes: [], candidateCount: 50,
      }),
      expect.objectContaining({
        indexDir: '/dense',
        allowedRetrieval: ['bm25', 'dense', 'hybrid'],
        allowedDenseIndexes: ['exact', 'hnsw'],
        candidateCount: 80,
        modelCacheDir: '/models',
        denseModelId: 'model',
      }),
    ])
    await Promise.all([bm25.dispose(), dense.dispose()])
  })

  it('disposes the context when provider setup fails', async () => {
    cordis.plugin.mockRejectedValueOnce(new Error('provider setup failed'))
    await expect(createKnowledgeComparisonProvider('/index', manifest(false), 1, undefined))
      .rejects.toThrow('provider setup failed')
    expect(cordis.dispose).toHaveBeenCalledOnce()
  })

  it('collapses document hits and retains optional metadata from the best rank', async () => {
    const result: KnowledgeSearchResult = {
      strategy: { retrieval: 'bm25', rerank: false },
      hits: [
        {
          documentId: KnowledgeDocumentId('doc'),
          chunkId: KnowledgeChunkId('doc:0'),
          text: 'first',
          score: 2,
          title: 'Title',
          source: 'Source',
          sourceVersion: 'v2',
          validFrom: '2026-01-01T00:00:00.000Z',
          validUntil: '2027-01-01T00:00:00.000Z',
          supersedes: KnowledgeDocumentId('old'),
        },
        {
          documentId: KnowledgeDocumentId('doc'),
          chunkId: KnowledgeChunkId('doc:1'),
          text: 'second',
          score: 1,
        },
        {
          documentId: KnowledgeDocumentId('plain'),
          chunkId: KnowledgeChunkId('plain:0'),
          text: 'plain',
          score: 0.5,
        },
      ],
    }
    const provider: KnowledgeComparisonProvider = {
      search: () => Promise.resolve(result),
      dispose: () => Promise.resolve(),
    }
    await expect(runKnowledgeComparisonSide(provider, { query: 'q', maxResults: 3 })).resolves.toMatchObject({
      strategy: result.strategy,
      documents: [
        { documentId: 'doc', bestRank: 1, score: 2, title: 'Title', source: 'Source', sourceVersion: 'v2' },
        { documentId: 'plain', bestRank: 3, score: 0.5 },
      ],
    })
  })

  it('normalizes Error and non-Error provider failures', async () => {
    const errorProvider: KnowledgeComparisonProvider = {
      search: () => Promise.reject(new Error('search failed')),
      dispose: () => Promise.resolve(),
    }
    await expect(runKnowledgeComparisonSide(errorProvider, { query: 'q', maxResults: 1 }))
      .resolves.toMatchObject({ error: 'search failed' })
  })
})
