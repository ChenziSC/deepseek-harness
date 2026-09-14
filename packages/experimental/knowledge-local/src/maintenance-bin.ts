#!/usr/bin/env node
/**
 * Process entry point for deterministic, offline knowledge maintenance.
 * @module @deepseek-ai/dsh-experimental-knowledge-local/maintenance-bin
 */

import { runMaintenanceCli } from './maintenance-cli.ts'

/* v8 ignore start -- thin process adapter over the unit-tested CLI function */
try {
  process.exitCode = await runMaintenanceCli(process.argv.slice(2), process.stdout, process.stderr)
} catch (error) {
  process.stderr.write(`dsh-knowledge-maintenance: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 2
}
/* v8 ignore stop */
