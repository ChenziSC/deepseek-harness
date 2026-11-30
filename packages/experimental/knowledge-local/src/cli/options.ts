/** Shared primitive option parsing for `dsh-knowledge` commands. */

import type { ChunkingStrategy } from '../chunker.ts'

/** Shared corpus and chunking flags used by `dsh-knowledge index`. */
export const CORPUS_CHUNKING_OPTIONS = {
  corpus: { type: 'string' },
  output: { type: 'string' },
  'model-cache-dir': { type: 'string' },
  'max-tokens': { type: 'string', default: '384' },
  'overlap-tokens': { type: 'string', default: '64' },
  'chunking-strategy': { type: 'string', default: 'markdown-structure-v1' },
} as const

/** Writable stream used by command handlers without requiring a process global. */
export interface CliOutput extends Pick<NodeJS.WriteStream, 'write'> {
  readonly isTTY?: boolean
}

/** Readable stream used for interactive command input. */
export interface CliInput extends NodeJS.ReadableStream {
  readonly isTTY?: boolean
}

/**
 * Return a non-empty required option value.
 * @param value - parsed CLI flag value.
 * @param option - flag name without leading `--`.
 * @returns the validated non-empty string.
 */
export function required(value: string | undefined, option: string): string {
  if (value === undefined || value.trim().length === 0) throw new TypeError(`--${option} is required`)
  return value
}

/**
 * Parse one finite numeric option.
 * @param value - parsed CLI flag value.
 * @param option - flag name without leading `--`.
 * @returns the parsed finite number.
 */
export function numberOption(value: string | undefined, option: string): number {
  const parsed = Number(required(value, option))
  if (!Number.isFinite(parsed)) throw new TypeError(`--${option} must be a finite number`)
  return parsed
}

/**
 * Parse one supported chunking strategy.
 * @param value - parsed CLI flag value.
 * @returns validated chunking strategy identifier.
 */
export function chunkingStrategy(value: string | undefined): ChunkingStrategy {
  if (value === 'token-window-v1' || value === 'markdown-structure-v1') return value
  throw new TypeError('--chunking-strategy must be token-window-v1 or markdown-structure-v1')
}
