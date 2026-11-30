/** Strict Generic JSONL input parsing for offline knowledge indexing. */

import {
  KnowledgeDocumentId,
  type KnowledgeDocumentMetadata,
  type KnowledgeDocumentId as KnowledgeDocumentIdType,
} from '@deepseek-ai/dsh-knowledge'
import { compareCodePoints } from './ordering.ts'
import { parseRfc3339Instant } from './rfc3339.ts'

/** One validated source document before chunking. */
export interface CorpusDocument extends KnowledgeDocumentMetadata {
  readonly id: KnowledgeDocumentIdType
  readonly text: string
  readonly title?: string
  readonly source?: string
  readonly validFromMs?: number
  readonly validUntilMs?: number
}

/** Input error carrying the source file and one-based line number. */
export class CorpusFormatError extends Error {
  constructor(source: string, line: number, message: string, options?: ErrorOptions) {
    super(`${source}:${line}: ${message}`, options)
    this.name = 'CorpusFormatError'
  }
}

const GENERIC_CORPUS_FIELDS = new Set([
  'id',
  'text',
  'title',
  'source',
  'sourceVersion',
  'validFrom',
  'validUntil',
  'supersedes',
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function assertFields(value: Record<string, unknown>, allowed: ReadonlySet<string>, source: string, line: number): void {
  const unknown = Object.keys(value).find(field => !allowed.has(field))
  if (unknown !== undefined) throw new CorpusFormatError(source, line, `unknown field ${JSON.stringify(unknown)}`)
}

function parseJsonLine(lineText: string, source: string, line: number): Record<string, unknown> {
  let value: unknown
  try {
    value = JSON.parse(lineText) as unknown
  } catch (error) {
    throw new CorpusFormatError(source, line, 'invalid JSON', { cause: error })
  }
  if (!isRecord(value)) throw new CorpusFormatError(source, line, 'expected a JSON object')
  return value
}

/**
 * Parse one Generic JSONL record without retaining earlier documents.
 * @param lineText - one non-blank JSONL line.
 * @param source - source label used in diagnostics.
 * @param line - one-based source line number.
 * @returns one validated source document.
 */
export function parseCorpusDocumentLine(
  lineText: string,
  source: string,
  line: number,
): CorpusDocument {
  const value = parseJsonLine(lineText, source, line)
  assertFields(value, GENERIC_CORPUS_FIELDS, source, line)
  const id = requiredString(value['id'], 'id', source, line)
  const title = optionalString(value['title'], 'title', source, line)
  const documentSource = optionalString(value['source'], 'source', source, line)
  const sourceVersion = optionalString(value['sourceVersion'], 'sourceVersion', source, line)
  if (sourceVersion !== undefined && sourceVersion.trim().length === 0) {
    throw new CorpusFormatError(source, line, 'sourceVersion must be a non-empty string')
  }
  const validFrom = optionalInstant(value['validFrom'], 'validFrom', source, line)
  const validUntil = optionalInstant(value['validUntil'], 'validUntil', source, line)
  if (validFrom !== undefined && validUntil !== undefined && validFrom.epochMs >= validUntil.epochMs) {
    throw new CorpusFormatError(source, line, 'validFrom must be earlier than validUntil')
  }
  const supersedes = optionalString(value['supersedes'], 'supersedes', source, line)
  if (supersedes === id) throw new CorpusFormatError(source, line, 'supersedes must differ from id')
  return {
    id: KnowledgeDocumentId(id),
    text: requiredString(value['text'], 'text', source, line),
    ...(title === undefined ? {} : { title }),
    ...(documentSource === undefined ? {} : { source: documentSource }),
    ...(sourceVersion === undefined ? {} : { sourceVersion }),
    ...(validFrom === undefined ? {} : { validFrom: validFrom.text, validFromMs: validFrom.epochMs }),
    ...(validUntil === undefined ? {} : { validUntil: validUntil.text, validUntilMs: validUntil.epochMs }),
    ...(supersedes === undefined ? {} : { supersedes: KnowledgeDocumentId(supersedes) }),
  }
}

function requiredString(value: unknown, field: string, source: string, line: number): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new CorpusFormatError(source, line, `${field} must be a non-empty string`)
  }
  return value
}

function optionalString(value: unknown, field: string, source: string, line: number): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new CorpusFormatError(source, line, `${field} must be a string`)
  return value
}

function optionalInstant(
  value: unknown,
  field: string,
  source: string,
  line: number,
): { readonly text: string; readonly epochMs: number } | undefined {
  const text = optionalString(value, field, source, line)
  if (text === undefined) return undefined
  try {
    return parseRfc3339Instant(text, field)
  } catch (error) {
    throw new CorpusFormatError(source, line, (error as Error).message, { cause: error })
  }
}

/**
 * Parse the generic strict knowledge corpus JSONL format.
 * @param text - complete JSONL contents.
 * @param source - source label used in diagnostics.
 * @returns validated documents sorted by identifier.
 */
export function parseCorpusJsonl(text: string, source = 'corpus.jsonl'): CorpusDocument[] {
  const documents: CorpusDocument[] = []
  const ids = new Set<string>()
  for (const [index, line] of text.split('\n').entries()) {
    if (line.trim().length === 0) continue
    const document = parseCorpusDocumentLine(line, source, index + 1)
    if (ids.has(document.id)) {
      throw new CorpusFormatError(source, index + 1, `duplicate document id ${JSON.stringify(document.id)}`)
    }
    ids.add(document.id)
    documents.push(document)
  }
  return documents.sort((left, right) => compareCodePoints(left.id, right.id))
}
