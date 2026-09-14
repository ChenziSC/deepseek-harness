import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { KnowledgeDocumentId } from '@deepseek-ai/dsh-experimental-knowledge'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../src/tokenizer.ts', () => ({
  BGE_SMALL_EN_MODEL_ID: 'test-tokenizer',
  BGE_SMALL_EN_REVISION: 'a'.repeat(40),
  BGE_M3_MODEL_ID: 'test-tokenizer',
  BGE_M3_REVISION: 'a'.repeat(40),
  loadBgeChunkTokenizer: vi.fn(() => Promise.resolve({
    countTokens: (text: string) => text.match(/\S+/gu)?.length ?? 0,
  })),
}))

import { buildKnowledgeIndex } from '../src/index-builder.ts'
import { runMaintenanceCli } from '../src/maintenance-cli.ts'
import { genericDocumentSha256, parseGenericKnowledgeCorpus } from '../src/offline/maintenance/materialize.ts'
import {
  KnowledgeClaimId,
  KnowledgeEvidenceId,
  KnowledgeValidationCaseId,
  maintenanceSha256,
  renderMaintenanceJson,
  renderMaintenanceJsonl,
  type KnowledgeEvidenceRef,
  type KnowledgeProposal,
  type KnowledgeReview,
  type KnowledgeValidationCase,
} from '../src/offline/maintenance/records.ts'
import { sink } from './maintenance-test-fixtures.ts'

const execFileAsync = promisify(execFile)
const temporaryDirectories: string[] = []

async function git(root: string, args: readonly string[]): Promise<void> {
  await execFileAsync('git', [...args], { cwd: root })
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

describe('dsh-knowledge-maintenance assembled workflow', () => {
  it('creates, reviews, builds, compares, and explicitly applies one BM25 update', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-maintenance-workflow-'))
    temporaryDirectories.push(root)
    await git(root, ['init', '-q'])
    await git(root, ['config', 'user.email', 'maintenance@example.invalid'])
    await git(root, ['config', 'user.name', 'Maintenance Test'])
    const baseDocuments = [
      { id: 'policy', text: 'annual leave is ten days', sourceVersion: 'v1' },
      { id: 'travel', text: 'travel expenses require receipts' },
    ]
    const corpusPath = join(root, 'corpus.jsonl')
    const evidencePath = join(root, 'evidence.md')
    const coreCasesPath = join(root, 'core-cases.jsonl')
    const currentIndexDir = join(root, 'current-index')
    const corpusText = `${baseDocuments.map(document => JSON.stringify(document)).join('\n')}\n`
    const evidenceText = 'Annual leave is fifteen days.\n'
    const coreCase: KnowledgeValidationCase = {
      formatVersion: 1 as const,
      caseId: KnowledgeValidationCaseId('travel-regression'),
      category: 'regression',
      query: 'travel expenses receipts',
      maxResults: 10,
      requiredDocumentIds: [KnowledgeDocumentId('travel')],
    }
    await Promise.all([
      writeFile(corpusPath, corpusText),
      writeFile(evidencePath, evidenceText),
      writeFile(coreCasesPath, renderMaintenanceJsonl([coreCase])),
      mkdir(join(root, 'models')),
    ])
    await buildKnowledgeIndex({
      corpusText,
      outputDir: currentIndexDir,
      tokenizer: { countTokens: text => text.match(/\S+/gu)?.length ?? 0 },
      chunking: { maxTokens: 16, overlapTokens: 0 },
    })
    await writeFile(join(root, 'maintenance.json'), JSON.stringify({
      formatVersion: 1 as const,
      corpusPath: 'corpus.jsonl',
      currentIndexDir: 'current-index',
      cacheRoot: '.cache/knowledge-maintenance',
      modelCacheDir: 'models',
      derivedCacheDir: '.cache/derived',
      vectorCacheDir: '.cache/vectors',
      coreValidationCasesPath: 'core-cases.jsonl',
    }))
    await git(root, ['add', 'corpus.jsonl', 'evidence.md', 'core-cases.jsonl', 'maintenance.json'])
    await git(root, ['commit', '-qm', 'fixture'])
    const { stdout: revisionOutput } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' })
    const revision = revisionOutput.trim()
    const change = 'kc-20260911-annual-leave'
    const stdout = sink()
    const stderr = sink()

    expect(await runMaintenanceCli([
      'create', '--workspace', root, '--change', change, '--summary', 'Refresh annual leave',
      '--intent', 'Replace the outdated annual leave allowance.', '--requested-by', 'operator',
    ], stdout, stderr)).toBe(0)
    const changeDir = join(root, '.knowledge-maintenance', 'changes', change)
    const request = JSON.parse(await readFile(join(changeDir, 'request.json'), 'utf8')) as {
      baseCorpusSha256: string
    }
    const evidence: KnowledgeEvidenceRef = {
      formatVersion: 1,
      evidenceId: KnowledgeEvidenceId('leave-policy'),
      kind: 'repository-file',
      locator: 'evidence.md',
      revision,
      sha256: maintenanceSha256(evidenceText),
      capturedAt: '2026-09-11T09:00:00.000Z',
      description: 'Approved leave policy source',
    }
    const old = parseGenericKnowledgeCorpus(corpusText, 'fixture')[0] as ReturnType<
      typeof parseGenericKnowledgeCorpus
    >[number]
    const proposal: KnowledgeProposal = {
      formatVersion: 1,
      changeId: change as KnowledgeProposal['changeId'],
      round: 1,
      createdAt: '2026-09-11T09:01:00.000Z',
      baseCorpusSha256: request.baseCorpusSha256,
      summary: 'Update the annual leave allowance.',
      operations: [{
        kind: 'replace',
        operationId: 'replace-leave-policy',
        documentId: old.id,
        expectedDocumentSha256: genericDocumentSha256(old),
        document: { ...old, text: 'annual leave is fifteen days', sourceVersion: 'v2' },
        claimIds: [KnowledgeClaimId('leave-days')],
      }],
      claims: [{
        claimId: KnowledgeClaimId('leave-days'),
        statement: 'Annual leave is fifteen days.',
        operationIds: ['replace-leave-policy'],
        evidenceIds: [evidence.evidenceId],
      }],
      proposerReport: {
        searchedQueries: ['annual leave allowance'],
        inspectedDocumentIds: [old.id],
        unresolvedQuestions: [],
      },
    }
    const targetCase: KnowledgeValidationCase = {
      formatVersion: 1,
      caseId: KnowledgeValidationCaseId('leave-target'),
      category: 'target',
      query: 'annual leave fifteen days',
      maxResults: 5,
      requiredDocumentIds: [old.id],
      maxRequiredRank: 3,
    }
    const roundDir = join(changeDir, 'rounds', '001')
    await mkdir(roundDir)
    await Promise.all([
      writeFile(join(changeDir, 'evidence.jsonl'), renderMaintenanceJsonl([evidence])),
      writeFile(join(roundDir, 'proposal.json'), renderMaintenanceJson(proposal)),
      writeFile(join(roundDir, 'validation-cases.jsonl'), renderMaintenanceJsonl([targetCase])),
    ])

    expect(await runMaintenanceCli([
      'preflight', '--workspace', root, '--change', change, '--round', '1',
    ], sink(), stderr)).toBe(0)
    const review: KnowledgeReview = {
      formatVersion: 1,
      changeId: proposal.changeId,
      round: 1,
      reviewedAt: '2026-09-11T09:02:00.000Z',
      reviewerIdentity: 'independent-reviewer',
      decision: 'approved',
      reviewedEvidenceIds: [evidence.evidenceId],
      findings: [],
      summary: 'Evidence and validation coverage support the update.',
    }
    await writeFile(join(roundDir, 'review.json'), renderMaintenanceJson(review))
    expect(await runMaintenanceCli([
      'record-decision', '--workspace', root, '--change', change, '--round', '1',
    ], sink(), stderr)).toBe(0)
    expect(await runMaintenanceCli([
      'build-candidate', '--workspace', root, '--change', change,
    ], sink(), stderr)).toBe(0)
    const reusedBuild = sink()
    expect(await runMaintenanceCli([
      'build-candidate', '--workspace', root, '--change', change,
    ], reusedBuild, stderr)).toBe(0)
    expect(JSON.parse(reusedBuild.output)).toMatchObject({ reused: true })
    expect(await runMaintenanceCli([
      'compare', '--workspace', root, '--change', change,
    ], sink(), stderr)).toBe(0)
    expect(await runMaintenanceCli([
      'compare', '--workspace', root, '--change', change,
    ], sink(), stderr)).toBe(2)
    const ready = sink()
    expect(await runMaintenanceCli(['status', '--workspace', root, '--change', change], ready, stderr)).toBe(0)
    expect(JSON.parse(ready.output)).toMatchObject({ state: 'ready_to_apply' })
    expect(await runMaintenanceCli([
      'status', '--workspace', root, '--change', change, '--round', '1',
    ], sink(), stderr)).toBe(2)
    expect(await runMaintenanceCli([
      'apply', '--workspace', root, '--change', change, '--confirm', 'wrong', '--operator', 'operator',
    ], sink(), stderr)).toBe(2)
    stderr.output = ''

    expect(await runMaintenanceCli([
      'apply', '--workspace', root, '--change', change, '--confirm', change, '--operator', 'operator',
    ], sink(), stderr)).toBe(0)
    expect(await readFile(corpusPath, 'utf8')).toContain('fifteen days')
    const applied = sink()
    expect(await runMaintenanceCli(['status', '--workspace', root, '--change', change], applied, stderr)).toBe(0)
    expect(JSON.parse(applied.output)).toMatchObject({ state: 'applied' })
    expect(stderr.output).toBe('')
  })
})
