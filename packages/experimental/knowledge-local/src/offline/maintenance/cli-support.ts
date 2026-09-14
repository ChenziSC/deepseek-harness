/** Shared option parsing, workspace loading, and read-only Git checks for maintenance commands. */

import { execFile } from 'node:child_process'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { parseArgs, promisify } from 'node:util'
import { required } from '../../cli/options.ts'
import { parseKnowledgeMaintenanceConfig } from './input-records.ts'
import { KnowledgeChangeId } from './records.ts'
import { loadKnowledgeChangeSnapshot } from './state.ts'

const execFileAsync = promisify(execFile)

/** Workspace and change identity accepted by commands that operate on an existing change. */
export interface MaintenanceCommandOptions {
  readonly workspace: string
  readonly changeId: ReturnType<typeof KnowledgeChangeId>
}

function validatedChangeId(value: string): ReturnType<typeof KnowledgeChangeId> {
  if (!/^kc-\d{8}-[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/u.test(value)) {
    throw new TypeError('--change must match kc-YYYYMMDD-<lowercase-id>')
  }
  return KnowledgeChangeId(value)
}

/** Parse workspace, change, and optional round flags shared by existing-change commands. */
export function parseCommonOptions(
  argv: readonly string[],
): MaintenanceCommandOptions & { readonly round?: number } {
  const { values } = parseArgs({
    args: [...argv],
    allowPositionals: false,
    strict: true,
    options: {
      workspace: { type: 'string' },
      change: { type: 'string' },
      round: { type: 'string' },
    },
  })
  const rawChangeId = required(values.change, 'change')
  let round: number | undefined
  if (values.round !== undefined) {
    round = Number(values.round)
    if (!Number.isSafeInteger(round) || round < 1 || round > 999) {
      throw new TypeError('--round must be an integer from 1 through 999')
    }
  }
  return {
    workspace: resolve(required(values.workspace, 'workspace')),
    changeId: validatedChangeId(rawChangeId),
    ...(round === undefined ? {} : { round }),
  }
}

/** Parse the explicit confirmation and operator identity required by apply. */
export function parseApplyOptions(argv: readonly string[]): MaintenanceCommandOptions & {
  readonly confirmation: string
  readonly operatorIdentity: string
} {
  const { values } = parseArgs({
    args: [...argv],
    allowPositionals: false,
    strict: true,
    options: {
      workspace: { type: 'string' },
      change: { type: 'string' },
      confirm: { type: 'string' },
      operator: { type: 'string' },
    },
  })
  return {
    workspace: resolve(required(values.workspace, 'workspace')),
    changeId: validatedChangeId(required(values.change, 'change')),
    confirmation: required(values.confirm, 'confirm'),
    operatorIdentity: required(values.operator, 'operator'),
  }
}

/** Parse the operator-supplied fields used to create an immutable request. */
export function parseCreateOptions(argv: readonly string[]): MaintenanceCommandOptions & {
  readonly summary: string
  readonly intent: string
  readonly requestedBy: string
} {
  const { values } = parseArgs({
    args: [...argv],
    allowPositionals: false,
    strict: true,
    options: {
      workspace: { type: 'string' },
      change: { type: 'string' },
      summary: { type: 'string' },
      intent: { type: 'string' },
      'requested-by': { type: 'string' },
    },
  })
  return {
    workspace: resolve(required(values.workspace, 'workspace')),
    changeId: validatedChangeId(required(values.change, 'change')),
    summary: required(values.summary, 'summary'),
    intent: required(values.intent, 'intent'),
    requestedBy: required(values['requested-by'], 'requested-by'),
  }
}

/** Load and cross-check the configured workspace and immutable change records. */
export async function loadMaintenanceWorkspace(options: MaintenanceCommandOptions) {
  const config = parseKnowledgeMaintenanceConfig(await readFile(join(options.workspace, 'maintenance.json'), 'utf8'))
  const changeDir = join(options.workspace, '.knowledge-maintenance', 'changes', options.changeId)
  const snapshot = await loadKnowledgeChangeSnapshot(changeDir)
  if (snapshot.request.changeId !== options.changeId) {
    throw new TypeError(`change directory ${options.changeId} contains request ${snapshot.request.changeId}`)
  }
  if (snapshot.request.corpusPath !== config.corpusPath) {
    throw new TypeError(`change ${options.changeId} request corpusPath does not match maintenance.json`)
  }
  return { config, changeDir, snapshot }
}

/** Run a read-only Git command inside the knowledge workspace. */
export async function readGit(workspace: string, arguments_: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', [...arguments_], { cwd: workspace, encoding: 'utf8' })
  return stdout
}

/** Reject a source corpus with tracked worktree changes. */
export async function assertCorpusPathClean(workspace: string, corpusPath: string): Promise<void> {
  const output = await readGit(workspace, ['status', '--porcelain=v1', '--untracked-files=no', '--', corpusPath])
  if (output.trim().length > 0) {
    throw new TypeError(`knowledge corpus ${corpusPath} has uncommitted changes`)
  }
}

function optionValue(argv: readonly string[], name: string): string {
  const index = argv.indexOf(`--${name}`)
  const value = argv[index + 1]
  if (index < 0 || value === undefined) throw new TypeError(`--${name} is required`)
  return value
}

/** Serialize one mutating command for a change while always releasing its local lock. */
export async function withMaintenanceCommandLock<T>(
  argv: readonly string[],
  task: () => Promise<T>,
): Promise<T> {
  const workspace = resolve(optionValue(argv, 'workspace'))
  const changeId = validatedChangeId(optionValue(argv, 'change'))
  const config = parseKnowledgeMaintenanceConfig(await readFile(join(workspace, 'maintenance.json'), 'utf8'))
  const lockParent = join(workspace, config.cacheRoot, changeId)
  const lockPath = join(lockParent, '.command-lock')
  await mkdir(lockParent, { recursive: true })
  try {
    await mkdir(lockPath)
  } catch (error) {
    /* v8 ignore else -- other mkdir failures are propagated unchanged by the following throw. */
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new TypeError(`knowledge-maintenance: change ${changeId} already has a running command`)
    }
    /* v8 ignore next -- platform filesystem errors are propagated without translation. */
    throw error
  }
  try {
    await writeFile(join(lockPath, 'owner.json'), `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })}\n`)
    return await task()
  } finally {
    await rm(lockPath, { recursive: true, force: true })
  }
}
