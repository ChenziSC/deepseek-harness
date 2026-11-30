/** Provider-neutral types for the experimental knowledge retrieval capability. */

import type { Branded } from '@deepseek-ai/dsh-brand'

/** Stable identifier of one source document. */
export type KnowledgeDocumentId = Branded<'KnowledgeDocumentId'>

/**
 * Convert a validated source identifier into its public nominal type.
 * @param value - validated source-document identifier.
 * @returns the branded source-document identifier.
 */
export function KnowledgeDocumentId(value: string): KnowledgeDocumentId {
  return value as KnowledgeDocumentId
}

/** Stable identifier of one indexed document fragment. */
export type KnowledgeChunkId = Branded<'KnowledgeChunkId'>

/**
 * Convert a validated fragment identifier into its public nominal type.
 * @param value - validated indexed-fragment identifier.
 * @returns the branded indexed-fragment identifier.
 */
export function KnowledgeChunkId(value: string): KnowledgeChunkId {
  return value as KnowledgeChunkId
}

/** Optional source-owned version and validity metadata for one document. */
export interface KnowledgeDocumentMetadata {
  /** Opaque version label supplied by the source system. */
  readonly sourceVersion?: string
  /** Inclusive RFC 3339 instant at which the document becomes effective. */
  readonly validFrom?: string
  /** Exclusive RFC 3339 instant at which the document stops being effective. */
  readonly validUntil?: string
  /** Optional identifier of the document directly replaced by this document. */
  readonly supersedes?: KnowledgeDocumentId
}

/** One provider-neutral retrieval request. */
export interface KnowledgeSearchRequest {
  /** Non-empty natural-language query. */
  readonly query: string
  /** Maximum number of ranked hits the provider may return. */
  readonly maxResults: number
  /** Optional RFC 3339 instant used for validity filtering at a requested time. */
  readonly asOf?: string
}

/** One ranked fragment returned by a knowledge provider. */
export interface KnowledgeHit extends KnowledgeDocumentMetadata {
  /** Original source-document identifier. */
  readonly documentId: KnowledgeDocumentId
  /** Stable fragment identifier. */
  readonly chunkId: KnowledgeChunkId
  /** Optional source title. */
  readonly title?: string
  /** Optional Markdown heading path enclosing the ranked fragment. */
  readonly sectionPath?: string
  /** Original fragment text. */
  readonly text: string
  /** Optional de-duplicated text immediately before the ranked fragment. */
  readonly previousText?: string
  /** Optional de-duplicated text immediately after the ranked fragment. */
  readonly nextText?: string
  /** Optional source label; not necessarily a URL or filesystem path. */
  readonly source?: string
  /** Finite score comparable only within this response. */
  readonly score: number
}

/** Provider-neutral ranked retrieval result. */
export interface KnowledgeSearchResult {
  /** Hits in final descending rank order. */
  readonly hits: readonly KnowledgeHit[]
}
