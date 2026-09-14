import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runMaintenanceCli } from '../src/maintenance-cli.ts'
import { renderGenericKnowledgeDocument } from '../src/offline/maintenance/materialize.ts'
import {
  renderMaintenanceJson,
  renderMaintenanceJsonl,
  type KnowledgeReview,
} from '../src/offline/maintenance/records.ts'
import {
  changeId,
  evidence,
  oldDocument,
  preflight,
  proposal,
  request,
  review,
  sink,
  validationCase,
} from './maintenance-test-fixtures.ts'

const temporaryDirectories: string[] = []

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

async function workspace(round = false): Promise<{ root: string; changeDir: string; roundDir: string }> {
  const root = await mkdtemp(join(tmpdir(), 'knowledge-maintenance-cli-edge-'))
  temporaryDirectories.push(root)
  const changeDir = join(root, '.knowledge-maintenance', 'changes', changeId)
  const roundDir = join(changeDir, 'rounds', '001')
  await mkdir(round ? roundDir : changeDir, { recursive: true })
  await Promise.all([
    writeFile(join(root, 'maintenance.json'), JSON.stringify({
      formatVersion: 1,
      corpusPath: 'knowledge/corpus.jsonl',
      currentIndexDir: 'index/current',
      cacheRoot: '.cache/maintenance',
      coreValidationCasesPath: 'knowledge/cases.jsonl',
    })),
    writeFile(join(changeDir, 'request.json'), renderMaintenanceJson(request)),
    writeFile(join(changeDir, 'evidence.jsonl'), renderMaintenanceJsonl([evidence])),
  ])
  if (round) await writeFile(join(roundDir, 'proposal.json'), renderMaintenanceJson(proposal()))
  return { root, changeDir, roundDir }
}

async function expectCliFailure(root: string, args: readonly string[], message: string): Promise<void> {
  const stderr = sink()
  expect(await runMaintenanceCli([...args, '--workspace', root, '--change', changeId], sink(), stderr)).toBe(2)
  expect(stderr.output).toContain(message)
}

describe('maintenance CLI validation edges', () => {
  it('prints help for every help spelling and reports requested state without a round', async () => {
    for (const args of [[], ['--help'], ['-h']]) {
      const stdout = sink()
      expect(await runMaintenanceCli(args, stdout, sink())).toBe(0)
      expect(stdout.output).toContain('Usage: dsh-knowledge-maintenance')
    }
    const value = await workspace()
    const stdout = sink()
    expect(await runMaintenanceCli(['status', '--workspace', value.root, '--change', changeId], stdout, sink())).toBe(0)
    expect(JSON.parse(stdout.output)).toMatchObject({ state: 'requested', round: null })
  })

  it('requires rounds and selected records for preflight and materialization', async () => {
    const requested = await workspace()
    await expectCliFailure(requested.root, ['preflight'], '--round is required')
    await expectCliFailure(requested.root, ['preflight', '--round', '1'], 'does not contain round')
    await expectCliFailure(requested.root, ['materialize'], '--round is required')
    await expectCliFailure(requested.root, ['materialize', '--round', '1'], 'does not contain round')

    const proposed = await workspace(true)
    await expectCliFailure(proposed.root, ['preflight', '--round', '1'], 'does not contain validation-cases.jsonl')
    const casesText = renderMaintenanceJsonl([validationCase])
    await writeFile(join(proposed.roundDir, 'validation-cases.jsonl'), casesText)
    await writeFile(join(proposed.roundDir, 'preflight.json'), renderMaintenanceJson(
      preflight(renderMaintenanceJson(proposal()), casesText),
    ))
    await expectCliFailure(proposed.root, ['preflight', '--round', '1'], 'already contains immutable preflight.json')
  })

  it('requires one complete final review before recording a decision', async () => {
    const proposed = await workspace(true)
    await expectCliFailure(proposed.root, ['record-decision'], '--round is required')
    await expectCliFailure(proposed.root, ['record-decision', '--round', '2'], 'is not the final round')
    await expectCliFailure(proposed.root, ['record-decision', '--round', '1'], 'requires a passing preflight')

    const checked = await workspace(true)
    const proposalText = renderMaintenanceJson(proposal())
    const casesText = renderMaintenanceJsonl([validationCase])
    await Promise.all([
      writeFile(join(checked.roundDir, 'validation-cases.jsonl'), casesText),
      writeFile(join(checked.roundDir, 'preflight.json'), renderMaintenanceJson(preflight(proposalText, casesText))),
    ])
    await expectCliFailure(checked.root, ['record-decision', '--round', '1'], 'does not contain review.json')

    const changes = { ...review(), decision: 'changes_requested' } satisfies KnowledgeReview
    await writeFile(join(checked.roundDir, 'review.json'), renderMaintenanceJson(changes))
    await expectCliFailure(checked.root, ['record-decision', '--round', '1'], 'requested changes and is not final')
  })

  it('rejects final-stage commands before approval and their unsupported round flags', async () => {
    const value = await workspace()
    await expectCliFailure(value.root, ['build-candidate'], 'requires an approved decision')
    await expectCliFailure(value.root, ['build-candidate', '--round', '1'], 'does not accept --round')
    await expectCliFailure(value.root, ['compare'], 'requires an approved decision')
    await expectCliFailure(value.root, ['compare', '--round', '1'], 'does not accept --round')
    await expectCliFailure(value.root, ['apply', '--confirm', changeId, '--operator', 'operator'], 'is not ready to apply')
  })

  it('persists a failed preflight without materializing an invalid proposal', async () => {
    const value = await workspace(true)
    const baseline = `${renderGenericKnowledgeDocument(oldDocument)}\n`
    const scopedRequest = { ...request, baseCorpusSha256: (await import('../src/offline/maintenance/records.ts')).maintenanceSha256(baseline) }
    const invalidProposal = {
      ...proposal(scopedRequest.baseCorpusSha256),
      operations: [{ ...proposal(scopedRequest.baseCorpusSha256).operations[0], expectedDocumentSha256: '0'.repeat(64) }],
    }
    await mkdir(join(value.root, 'knowledge'), { recursive: true })
    await Promise.all([
      writeFile(join(value.root, 'knowledge', 'corpus.jsonl'), baseline),
      writeFile(join(value.changeDir, 'request.json'), renderMaintenanceJson(scopedRequest)),
      writeFile(join(value.roundDir, 'proposal.json'), renderMaintenanceJson(invalidProposal)),
      writeFile(join(value.roundDir, 'validation-cases.jsonl'), renderMaintenanceJsonl([validationCase])),
    ])
    const stderr = sink()
    expect(await runMaintenanceCli([
      'preflight', '--workspace', value.root, '--change', changeId, '--round', '1',
    ], sink(), stderr)).toBe(2)
    expect(stderr.output).toContain('preflight failed')
  })

  it('rejects a clean-but-non-HEAD corpus while creating a change', async () => {
    const value = await workspace()
    await mkdir(join(value.root, 'knowledge'))
    await writeFile(join(value.root, 'knowledge', 'corpus.jsonl'), 'base\n')
    const { execFile } = await import('node:child_process')
    const { promisify } = await import('node:util')
    const run = promisify(execFile)
    await run('git', ['init', '-q'], { cwd: value.root })
    await run('git', ['add', 'knowledge/corpus.jsonl', 'maintenance.json'], { cwd: value.root })
    await run('git', ['-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', 'commit', '-qm', 'base'], { cwd: value.root })
    await run('git', ['update-index', '--assume-unchanged', 'knowledge/corpus.jsonl'], { cwd: value.root })
    await writeFile(join(value.root, 'knowledge', 'corpus.jsonl'), 'changed\n')
    await expectCliFailure(value.root, [
      'create', '--summary', 'summary', '--intent', 'intent', '--requested-by', 'requester',
    ], 'does not match HEAD')
  })
})
