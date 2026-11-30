/** Pure resolution of deployment-owned local retrieval strategy. */

import { KnowledgeError } from '@deepseek-ai/dsh-knowledge'
import type {
  LocalKnowledgeDenseIndex,
  LocalKnowledgeRerank,
  LocalKnowledgeRetrieval,
  ResolvedLocalKnowledgeRetrieval,
} from './config.ts'

/** Provider policy used to resolve one search strategy. */
export interface KnowledgeSearchPolicy {
  readonly defaultRetrieval: LocalKnowledgeRetrieval
  readonly defaultDenseIndex: LocalKnowledgeDenseIndex
  readonly defaultRerank: LocalKnowledgeRerank
  readonly allowedRetrieval: readonly ResolvedLocalKnowledgeRetrieval[]
  readonly allowedDenseIndexes: readonly Exclude<LocalKnowledgeDenseIndex, 'auto'>[]
  readonly allowedRerank: boolean
}

/** Dense index capabilities recorded by one loaded index. */
export interface KnowledgeSearchCapabilities {
  readonly autoDenseIndex: Exclude<LocalKnowledgeDenseIndex, 'auto'>
  readonly availableDenseIndexes: readonly Exclude<LocalKnowledgeDenseIndex, 'auto'>[]
}

/** Concrete retrieval plan resolved before recall candidates exist. */
export interface KnowledgeSearchExecutionPlan {
  readonly retrieval: ResolvedLocalKnowledgeRetrieval
  readonly denseIndex?: Exclude<LocalKnowledgeDenseIndex, 'auto'>
  readonly rerank: LocalKnowledgeRerank
}

function hasExactTermSignal(query: string): boolean {
  return /(?:https?:\/\/|www\.)/iu.test(query)
    || /(?:^|\s)(?:[./~]|[A-Za-z]:\\)[^\s]+/u.test(query)
    || /\b(?:[A-Z][A-Z0-9_]{2,}|[a-z][A-Za-z0-9]*[A-Z][A-Za-z0-9]*|[A-Za-z0-9]+_[A-Za-z0-9_]+)\b/u.test(query)
    || /\b(?:0x)?[a-f0-9]{8,}\b/iu.test(query)
    || /\b\d{6,}\b/u.test(query)
}

function routedRetrieval(query: string): ResolvedLocalKnowledgeRetrieval {
  if (hasExactTermSignal(query)) return 'bm25'
  return 'dense'
}

function allowedRetrieval(
  preferred: ResolvedLocalKnowledgeRetrieval,
  allowed: readonly ResolvedLocalKnowledgeRetrieval[],
): ResolvedLocalKnowledgeRetrieval {
  const fallbacks: Record<ResolvedLocalKnowledgeRetrieval, readonly ResolvedLocalKnowledgeRetrieval[]> = {
    bm25: ['bm25', 'hybrid', 'dense'],
    dense: ['dense', 'hybrid', 'bm25'],
    hybrid: ['hybrid', 'dense', 'bm25'],
  }
  const selected = fallbacks[preferred].find(value => allowed.includes(value))
  /* v8 ignore next -- configuration validation requires a non-empty concrete allowed set. */
  if (selected === undefined) {
    throw new KnowledgeError('No knowledge retrieval strategy is allowed.', 'KNOWLEDGE_SEARCH_FAILED')
  }
  return selected
}

/**
 * Resolve one query against immutable deployment policy and index capabilities.
 * @param query - validated query text used by automatic routing.
 * @param policy - validated provider defaults and allowed values.
 * @param capabilities - immutable Dense index choices available to this provider.
 * @returns the complete high-level strategy to execute.
 */
export function resolveKnowledgeSearchStrategy(
  query: string,
  policy: KnowledgeSearchPolicy,
  capabilities: KnowledgeSearchCapabilities,
): KnowledgeSearchExecutionPlan {
  const retrieval = policy.defaultRetrieval === 'auto'
    ? allowedRetrieval(routedRetrieval(query), policy.allowedRetrieval)
    : policy.defaultRetrieval
  const rerank = policy.defaultRerank

  if (retrieval === 'bm25') return { retrieval, rerank }

  const denseIndex = policy.defaultDenseIndex === 'auto'
    ? capabilities.autoDenseIndex
    : policy.defaultDenseIndex
  if (!policy.allowedDenseIndexes.includes(denseIndex)) {
    throw new KnowledgeError(`Knowledge Dense index ${JSON.stringify(denseIndex)} is not allowed.`, 'KNOWLEDGE_SEARCH_FAILED')
  }
  if (!capabilities.availableDenseIndexes.includes(denseIndex)) {
    throw new KnowledgeError(`Knowledge index does not provide ${denseIndex} Dense retrieval.`, 'KNOWLEDGE_SEARCH_FAILED')
  }
  return { retrieval, denseIndex, rerank }
}
