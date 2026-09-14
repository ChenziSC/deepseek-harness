/** Strict primitives shared by maintenance record parsers. */

import { parseRfc3339Instant } from '../../rfc3339.ts'
import {
  KNOWLEDGE_MAINTENANCE_FORMAT_VERSION,
  KnowledgeChangeId,
  type KnowledgeCandidateBuildStatistics,
} from './records.ts'

const SIMPLE_ID = /^[a-z][a-z0-9-]{0,63}$/u
const CHANGE_ID = /^kc-\d{8}-[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/u

/** Require the current maintenance record format. */
export function maintenanceVersion(value: Record<string, unknown>, subject: string): void {
  if (value['formatVersion'] !== KNOWLEDGE_MAINTENANCE_FORMAT_VERSION) {
    throw new TypeError(`knowledge-maintenance: ${subject}.formatVersion must be 1`)
  }
}

/** Require one lowercase identifier used within a change. */
export function simpleIdentifier(value: unknown, subject: string): string {
  const id = nonEmptyString(value, subject)
  if (!SIMPLE_ID.test(id)) {
    throw new TypeError(`knowledge-maintenance: ${subject} must start with a lowercase letter and contain only lowercase letters, digits, or hyphens`)
  }
  return id
}

/** Require the dated identifier used for a change directory. */
export function maintenanceChangeId(value: unknown, subject: string): KnowledgeChangeId {
  const id = nonEmptyString(value, subject)
  if (!CHANGE_ID.test(id)) {
    throw new TypeError(`knowledge-maintenance: ${subject} must match kc-YYYYMMDD-<lowercase-id>`)
  }
  return KnowledgeChangeId(id)
}

/** Convert an unknown value to a plain record. */
export function record(value: unknown, subject: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(`knowledge-maintenance: ${subject} must be an object`)
  }
  return value as Record<string, unknown>
}

/** Require exactly the named fields. */
export function exactFields(value: Record<string, unknown>, fields: readonly string[], subject: string): void {
  const actual = Object.keys(value).sort()
  const expected = [...fields].sort()
  if (actual.length !== expected.length || actual.some((field, index) => field !== expected[index])) {
    throw new TypeError(`knowledge-maintenance: ${subject} fields are invalid`)
  }
}

/** Require exactly the required fields plus present optional fields. */
export function exactOptionalFields(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[],
  subject: string,
): void {
  const present = optional.filter(field => value[field] !== undefined)
  exactFields(value, [...required, ...present], subject)
}

/** Parse one JSON value with a stable diagnostic subject. */
export function parseJson(text: string, subject: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch (error) {
    throw new TypeError(`knowledge-maintenance: ${subject} is not valid JSON`, { cause: error })
  }
}

/** Require a non-empty string. */
export function nonEmptyString(value: unknown, subject: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`knowledge-maintenance: ${subject} must be a non-empty string`)
  }
  return value
}

/** Require a string, including the empty string when the owning field permits it. */
export function textString(value: unknown, subject: string): string {
  if (typeof value !== 'string') throw new TypeError(`knowledge-maintenance: ${subject} must be a string`)
  return value
}

/** Require a lowercase SHA-256 digest. */
export function digest(value: unknown, subject: string): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/u.test(value)) {
    throw new TypeError(`knowledge-maintenance: ${subject} must be a lowercase SHA-256 digest`)
  }
  return value
}

/** Require a positive round number. */
export function roundNumber(value: unknown, subject: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > 999) {
    throw new TypeError(`knowledge-maintenance: ${subject} must be an integer from 1 through 999`)
  }
  return value as number
}

/** Require a non-negative safe integer. */
export function count(value: unknown, subject: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new TypeError(`knowledge-maintenance: ${subject} must be a non-negative safe integer`)
  }
  return value as number
}

/** Parse the common add, replace, and remove count record. */
export function operationCounts(value: unknown, subject: string): {
  readonly added: number
  readonly replaced: number
  readonly removed: number
} {
  const item = record(value, subject)
  exactFields(item, ['added', 'replaced', 'removed'], subject)
  return {
    added: count(item['added'], `${subject}.added`),
    replaced: count(item['replaced'], `${subject}.replaced`),
    removed: count(item['removed'], `${subject}.removed`),
  }
}

/** Parse cache and rebuild statistics shared by build and validation records. */
export function candidateBuildStatistics(value: unknown, subject: string): KnowledgeCandidateBuildStatistics {
  const item = record(value, subject)
  exactFields(item, [
    'documentCacheHitCount', 'recomputedDocumentCount', 'reusedChunkCount', 'newChunkCount',
    'vectorCacheHitCount', 'encodedInputCount', 'embeddingBatchCount', 'hnswRebuilt',
  ], subject)
  return {
    documentCacheHitCount: count(item['documentCacheHitCount'], `${subject}.documentCacheHitCount`),
    recomputedDocumentCount: count(item['recomputedDocumentCount'], `${subject}.recomputedDocumentCount`),
    reusedChunkCount: count(item['reusedChunkCount'], `${subject}.reusedChunkCount`),
    newChunkCount: count(item['newChunkCount'], `${subject}.newChunkCount`),
    vectorCacheHitCount: count(item['vectorCacheHitCount'], `${subject}.vectorCacheHitCount`),
    encodedInputCount: count(item['encodedInputCount'], `${subject}.encodedInputCount`),
    embeddingBatchCount: count(item['embeddingBatchCount'], `${subject}.embeddingBatchCount`),
    hnswRebuilt: boolean(item['hnswRebuilt'], `${subject}.hnswRebuilt`),
  }
}

/** Require a finite number within an inclusive interval. */
export function boundedNumber(value: unknown, minimum: number, maximum: number, subject: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < minimum || value > maximum) {
    throw new TypeError(`knowledge-maintenance: ${subject} must be between ${minimum} and ${maximum}`)
  }
  return value
}

/** Require a supported string member. */
export function enumeration<T extends string>(value: unknown, allowed: readonly T[], subject: string): T {
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    throw new TypeError(`knowledge-maintenance: ${subject} is unsupported`)
  }
  return value as T
}

/** Require an array. */
export function array(value: unknown, subject: string): readonly unknown[] {
  if (!Array.isArray(value)) throw new TypeError(`knowledge-maintenance: ${subject} must be an array`)
  return value
}

/** Require a boolean. */
export function boolean(value: unknown, subject: string): boolean {
  if (typeof value !== 'boolean') throw new TypeError(`knowledge-maintenance: ${subject} must be a boolean`)
  return value
}

/** Require a timezone-qualified RFC 3339 instant and retain its original text. */
export function instant(value: unknown, subject: string): string {
  const text = nonEmptyString(value, subject)
  parseRfc3339Instant(text, subject)
  return text
}

/** Reject repeated string identifiers while preserving input order. */
export function uniqueStrings(values: readonly string[], subject: string): readonly string[] {
  if (new Set(values).size !== values.length) {
    throw new TypeError(`knowledge-maintenance: ${subject} must not contain duplicates`)
  }
  return values
}
