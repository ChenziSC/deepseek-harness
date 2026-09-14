import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  assertCorpusPathClean,
  loadMaintenanceWorkspace,
  parseApplyOptions,
  parseCommonOptions,
  parseCreateOptions,
  withMaintenanceCommandLock,
} from '../src/offline/maintenance/cli-support.ts'
import { renderMaintenanceJson } from '../src/offline/maintenance/records.ts'
import { changeId, request } from './maintenance-test-fixtures.ts'

const temporaryDirectories: string[] = []

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

async function workspace() {
  const root = await mkdtemp(join(tmpdir(), 'knowledge-maintenance-cli-support-'))
  temporaryDirectories.push(root)
  const changeDir = join(root, '.knowledge-maintenance', 'changes', changeId)
  await mkdir(changeDir, { recursive: true })
  await Promise.all([
    writeFile(join(root, 'maintenance.json'), JSON.stringify({
      formatVersion: 1,
      corpusPath: 'knowledge/corpus.jsonl',
      currentIndexDir: 'index/current',
      cacheRoot: '.cache/maintenance',
      coreValidationCasesPath: 'knowledge/cases.jsonl',
    })),
    writeFile(join(changeDir, 'request.json'), renderMaintenanceJson(request)),
  ])
  return { root, changeDir }
}

describe('maintenance CLI option and workspace support', () => {
  it('parses each option set and rejects invalid identifiers and rounds', () => {
    expect(parseCommonOptions(['--workspace', '.', '--change', changeId, '--round', '999']))
      .toMatchObject({ changeId, round: 999 })
    expect(parseApplyOptions([
      '--workspace', '.', '--change', changeId, '--confirm', changeId, '--operator', 'operator',
    ])).toMatchObject({ confirmation: changeId, operatorIdentity: 'operator' })
    expect(parseCreateOptions([
      '--workspace', '.', '--change', changeId, '--summary', 'summary', '--intent', 'intent',
      '--requested-by', 'requester',
    ])).toMatchObject({ summary: 'summary', intent: 'intent', requestedBy: 'requester' })
    expect(() => parseCommonOptions(['--workspace', '.', '--change', 'bad'])).toThrow('must match')
    for (const round of ['0', '1000', '1.5']) {
      expect(() => parseCommonOptions(['--workspace', '.', '--change', changeId, '--round', round]))
        .toThrow('integer from 1 through 999')
    }
  })

  it('rejects request identity and corpus configuration mismatches', async () => {
    const identity = await workspace()
    await writeFile(join(identity.changeDir, 'request.json'), JSON.stringify({
      ...request, changeId: 'kc-20260911-other',
    }))
    await expect(loadMaintenanceWorkspace({ workspace: identity.root, changeId }))
      .rejects.toThrow('contains request')

    const corpus = await workspace()
    await writeFile(join(corpus.root, 'maintenance.json'), JSON.stringify({
      formatVersion: 1,
      corpusPath: 'other.jsonl',
      currentIndexDir: 'index/current',
      cacheRoot: '.cache/maintenance',
      coreValidationCasesPath: 'knowledge/cases.jsonl',
    }))
    await expect(loadMaintenanceWorkspace({ workspace: corpus.root, changeId }))
      .rejects.toThrow('corpusPath')
  })

  it('detects tracked corpus edits', async () => {
    const value = await workspace()
    await mkdir(join(value.root, 'knowledge'))
    await writeFile(join(value.root, 'knowledge', 'corpus.jsonl'), 'base\n')
    const { execFile } = await import('node:child_process')
    const { promisify } = await import('node:util')
    const run = promisify(execFile)
    await run('git', ['init', '-q'], { cwd: value.root })
    await run('git', ['add', 'knowledge/corpus.jsonl'], { cwd: value.root })
    await run('git', ['-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', 'commit', '-qm', 'base'], { cwd: value.root })
    await writeFile(join(value.root, 'knowledge', 'corpus.jsonl'), 'changed\n')
    await expect(assertCorpusPathClean(value.root, 'knowledge/corpus.jsonl')).rejects.toThrow('uncommitted changes')
  })

  it('serializes commands and releases locks after success and failure', async () => {
    const value = await workspace()
    const args = ['--workspace', value.root, '--change', changeId]
    await expect(withMaintenanceCommandLock(args, () => Promise.resolve('done'))).resolves.toBe('done')
    await expect(withMaintenanceCommandLock(args, () => Promise.reject(new Error('task failed')))).rejects.toThrow('task failed')

    const lockPath = join(value.root, '.cache', 'maintenance', changeId, '.command-lock')
    await mkdir(lockPath, { recursive: true })
    await expect(withMaintenanceCommandLock(args, () => Promise.resolve())).rejects.toThrow('already has a running command')
    await expect(withMaintenanceCommandLock(['--workspace', value.root], () => Promise.resolve()))
      .rejects.toThrow('--change is required')

    const blocked = await workspace()
    await mkdir(join(blocked.root, '.cache'))
    await writeFile(join(blocked.root, '.cache', 'maintenance'), 'not a directory')
    await expect(withMaintenanceCommandLock([
      '--workspace', blocked.root, '--change', changeId,
    ], () => Promise.resolve())).rejects.toThrow()
  })
})
