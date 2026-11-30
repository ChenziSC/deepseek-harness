import { KnowledgeError } from '@deepseek-ai/dsh-knowledge'
import {
  resolveKnowledgeSearchStrategy,
  type KnowledgeSearchCapabilities,
  type KnowledgeSearchPolicy,
} from '../src/strategy.ts'
import { describe, expect, it } from 'vitest'

const policy: KnowledgeSearchPolicy = {
  defaultRetrieval: 'hybrid',
  defaultDenseIndex: 'auto',
  defaultRerank: 'off',
  allowedRetrieval: ['bm25', 'dense', 'hybrid'],
  allowedDenseIndexes: ['exact'],
  allowedRerank: true,
}

const capabilities: KnowledgeSearchCapabilities = {
  autoDenseIndex: 'exact',
  availableDenseIndexes: ['exact'],
}

describe('knowledge search strategy resolution', () => {
  it('resolves the default performance strategy without mutating policy', () => {
    expect(resolveKnowledgeSearchStrategy('ordinary scientific question', policy, capabilities)).toEqual({
      retrieval: 'hybrid',
      denseIndex: 'exact',
      rerank: 'off',
    })
    expect(policy).toMatchObject({ defaultDenseIndex: 'auto', defaultRerank: 'off' })
  })

  it('resolves deployment-configured retrieval and rerank modes', () => {
    expect(resolveKnowledgeSearchStrategy('alpha', { ...policy, defaultRetrieval: 'bm25' }, capabilities)).toEqual({
      retrieval: 'bm25',
      rerank: 'off',
    })
    expect(resolveKnowledgeSearchStrategy('alpha', { ...policy, defaultRetrieval: 'dense', defaultDenseIndex: 'exact', defaultRerank: 'auto' }, capabilities)).toEqual({
      retrieval: 'dense',
      denseIndex: 'exact',
      rerank: 'auto',
    })
  })

  it('routes exact terms to BM25 and other queries to Dense', () => {
    const automatic = { ...policy, defaultRetrieval: 'auto' as const }
    expect(resolveKnowledgeSearchStrategy('ERR_CONNECTION_RESET in api_client', automatic, capabilities))
      .toMatchObject({ retrieval: 'bm25' })
    expect(resolveKnowledgeSearchStrategy('光合作用是什么', automatic, capabilities))
      .toMatchObject({ retrieval: 'dense' })
    expect(resolveKnowledgeSearchStrategy('what powers photosynthesis', automatic, capabilities))
      .toMatchObject({ retrieval: 'dense' })
    expect(resolveKnowledgeSearchStrategy('hello 世界', automatic, capabilities))
      .toMatchObject({ retrieval: 'dense' })
  })

  it('constrains automatic routing to the configured allowed set', () => {
    const automatic = { ...policy, defaultRetrieval: 'auto' as const, allowedRetrieval: ['bm25'] as const }
    expect(resolveKnowledgeSearchStrategy('ordinary question', automatic, capabilities))
      .toEqual({ retrieval: 'bm25', rerank: 'off' })
  })

  it('rejects unavailable or disallowed Dense index selections with stable error codes', () => {
    expect(() => resolveKnowledgeSearchStrategy(
      'alpha',
      { ...policy, defaultRetrieval: 'dense', defaultDenseIndex: 'auto', allowedDenseIndexes: ['exact'] },
      { autoDenseIndex: 'hnsw', availableDenseIndexes: ['hnsw'] },
    )).toThrow(KnowledgeError)

    expect(() => resolveKnowledgeSearchStrategy(
      'alpha',
      { ...policy, defaultRetrieval: 'dense', defaultDenseIndex: 'hnsw', allowedDenseIndexes: ['exact', 'hnsw'] },
      capabilities,
    )).toThrow(expect.objectContaining({ code: 'KNOWLEDGE_SEARCH_FAILED' }))
  })
})
