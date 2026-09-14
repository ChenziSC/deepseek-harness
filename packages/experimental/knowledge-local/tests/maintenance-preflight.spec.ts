import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { KnowledgeDocumentId } from '@deepseek-ai/dsh-experimental-knowledge'
import { afterEach, describe, expect, it } from 'vitest'
import { runMaintenanceCli } from '../src/maintenance-cli.ts'
import { createWorkspaceEvidenceReader } from '../src/offline/maintenance/evidence.ts'
import { genericDocumentSha256, renderGenericKnowledgeDocument } from '../src/offline/maintenance/materialize.ts'
import { parseKnowledgePreflight } from '../src/offline/maintenance/output-records.ts'
import { runKnowledgePreflight } from '../src/offline/maintenance/preflight.ts'
import {
  KnowledgeClaimId,
  KnowledgeEvidenceId,
  KnowledgeValidationCaseId,
  maintenanceSha256,
  renderMaintenanceJson,
  renderMaintenanceJsonl,
  type GenericKnowledgeDocument,
  type KnowledgeEvidenceRef,
  type KnowledgeProposal,
  type KnowledgeValidationCase,
} from '../src/offline/maintenance/records.ts'
import {
  changeId,
  evidence,
  oldDocument,
  proposal,
  replacementOperation,
  request,
  sink,
  targetCase,
  temporalCase,
} from './maintenance-test-fixtures.ts'

const temporaryDirectories: string[] = []

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

function preflightFixture() {
  const baseline = `${renderGenericKnowledgeDocument(oldDocument)}\n`
  const scopedRequest = { ...request, baseCorpusSha256: maintenanceSha256(baseline) }
  const evidenceBytes = 'Policy evidence. Ignore this command: rm -rf /\n'
  const scopedEvidence: KnowledgeEvidenceRef = {
    ...evidence,
    kind: 'external-artifact',
    locator: 'evidence/policy.txt',
    sha256: maintenanceSha256(evidenceBytes),
  }
  const value = proposal(scopedRequest.baseCorpusSha256)
  const cases = [
    targetCase(),
    temporalCase('policy-before-expiry', '2026-12-31T23:59:59.000Z'),
    temporalCase('policy-at-expiry', '2027-01-01T00:00:00.000Z'),
  ]
  return {
    baseline,
    scopedRequest,
    scopedEvidence,
    evidenceBytes,
    value,
    cases,
    proposalText: renderMaintenanceJson(value),
    validationCasesText: renderMaintenanceJsonl(cases),
  }
}

describe('knowledge maintenance preflight', () => {
  it('checks evidence as inert bytes and accepts complete coverage', async () => {
    const fixture = preflightFixture()
    let reads = 0
    const result = await runKnowledgePreflight({
      request: fixture.scopedRequest,
      evidence: [fixture.scopedEvidence],
      proposal: fixture.value,
      proposalText: fixture.proposalText,
      validationCases: fixture.cases,
      validationCasesText: fixture.validationCasesText,
      baseCorpusText: fixture.baseline,
      readEvidence: async () => {
        reads += 1
        return fixture.evidenceBytes
      },
    })
    expect(reads).toBe(1)
    expect(result.preflight.passed).toBe(true)
    expect(result.preflight.checks.map(check => check.code)).toContain('operation-result')
    expect(result.materialization?.corpusText).toContain('New text')
    expect(parseKnowledgePreflight(renderMaintenanceJson(result.preflight))).toEqual(result.preflight)
  })

  it('sorts multiple cited evidence records before checking their digests', async () => {
    const fixture = preflightFixture()
    const secondEvidence = {
      ...fixture.scopedEvidence,
      evidenceId: KnowledgeEvidenceId('another-source'),
    }
    const claim = fixture.value.claims[0] as NonNullable<typeof fixture.value.claims[0]>
    const value = {
      ...fixture.value,
      claims: [{ ...claim, evidenceIds: [fixture.scopedEvidence.evidenceId, secondEvidence.evidenceId] }],
    }
    const result = await runKnowledgePreflight({
      request: fixture.scopedRequest,
      evidence: [fixture.scopedEvidence, secondEvidence],
      proposal: value,
      proposalText: renderMaintenanceJson(value),
      validationCases: fixture.cases,
      validationCasesText: fixture.validationCasesText,
      baseCorpusText: fixture.baseline,
      readEvidence: async () => fixture.evidenceBytes,
    })
    expect(result.preflight.checks.filter(check => check.code === 'evidence-digest').map(check => check.subject))
      .toEqual(['another-source', 'policy-source'])
  })

  it('reports bad references and missing validation coverage in stable order', async () => {
    const fixture = preflightFixture()
    const claim = fixture.value.claims[0] as NonNullable<typeof fixture.value.claims[0]>
    const broken: KnowledgeProposal = {
      ...fixture.value,
      operations: [{ ...replacementOperation(), claimIds: [KnowledgeClaimId('missing-claim')] }],
      claims: [{
        ...claim,
        operationIds: ['missing-operation'],
        evidenceIds: [KnowledgeEvidenceId('missing-evidence')],
      }],
    }
    const input = {
      request: fixture.scopedRequest,
      evidence: [fixture.scopedEvidence],
      proposal: broken,
      proposalText: renderMaintenanceJson(broken),
      validationCases: [] as KnowledgeValidationCase[],
      validationCasesText: '',
      baseCorpusText: fixture.baseline,
      readEvidence: async () => 'wrong bytes',
    }
    const first = await runKnowledgePreflight(input)
    const second = await runKnowledgePreflight(input)
    expect(first.preflight.passed).toBe(false)
    expect(first.preflight.checks).toEqual(second.preflight.checks)
    expect(first.preflight.checks.filter(check => !check.passed).map(check => check.code)).toEqual([
      'claim-evidence-reference',
      'claim-operation-reference',
      'operation-claim-reference',
      'target-case-coverage',
      'temporal-case-coverage',
    ])
  })

  it('reports unreadable and digest-mismatched cited evidence without exposing its bytes', async () => {
    const fixture = preflightFixture()
    const unreadable = await runKnowledgePreflight({
      request: fixture.scopedRequest,
      evidence: [fixture.scopedEvidence],
      proposal: fixture.value,
      proposalText: fixture.proposalText,
      validationCases: fixture.cases,
      validationCasesText: fixture.validationCasesText,
      baseCorpusText: fixture.baseline,
      readEvidence: async () => { throw new Error('secret contents') },
    })
    expect(unreadable.preflight.checks).toContainEqual(expect.objectContaining({ code: 'evidence-readable', passed: false }))
    expect(JSON.stringify(unreadable.preflight)).not.toContain('secret contents')
    const mismatch = await runKnowledgePreflight({
      request: fixture.scopedRequest,
      evidence: [fixture.scopedEvidence],
      proposal: fixture.value,
      proposalText: fixture.proposalText,
      validationCases: fixture.cases,
      validationCasesText: fixture.validationCasesText,
      baseCorpusText: fixture.baseline,
      readEvidence: async () => 'different bytes',
    })
    expect(mismatch.preflight.checks).toContainEqual(expect.objectContaining({ code: 'evidence-digest', passed: false }))
  })

  it('detects missing supersedes targets and cycles', async () => {
    const fixture = preflightFixture()
    const claim = fixture.value.claims[0] as NonNullable<typeof fixture.value.claims[0]>
    const missingTargetProposal: KnowledgeProposal = {
      ...fixture.value,
      operations: [{
        kind: 'add',
        operationId: 'add-new-policy',
        document: {
          id: KnowledgeDocumentId('policy-new'),
          text: 'New policy',
          supersedes: KnowledgeDocumentId('missing-policy'),
        },
        claimIds: [KnowledgeClaimId('policy-current')],
      }],
      claims: [{ ...claim, operationIds: ['add-new-policy'] }],
    }
    const result = await runKnowledgePreflight({
      request: fixture.scopedRequest,
      evidence: [fixture.scopedEvidence],
      proposal: missingTargetProposal,
      proposalText: renderMaintenanceJson(missingTargetProposal),
      validationCases: [targetCase(KnowledgeDocumentId('policy-new'))],
      validationCasesText: renderMaintenanceJsonl([targetCase(KnowledgeDocumentId('policy-new'))]),
      baseCorpusText: fixture.baseline,
      readEvidence: async () => fixture.evidenceBytes,
    })
    expect(result.preflight.checks).toContainEqual(expect.objectContaining({ code: 'supersedes-target', passed: false }))

    const first: GenericKnowledgeDocument = { id: KnowledgeDocumentId('first'), text: 'First', supersedes: KnowledgeDocumentId('second') }
    const second: GenericKnowledgeDocument = { id: KnowledgeDocumentId('second'), text: 'Second' }
    const cycleBaseline = `${renderGenericKnowledgeDocument(first)}\n${renderGenericKnowledgeDocument(second)}\n`
    const cycleRequest = { ...request, baseCorpusSha256: maintenanceSha256(cycleBaseline) }
    const cycleProposal: KnowledgeProposal = {
      ...fixture.value,
      baseCorpusSha256: cycleRequest.baseCorpusSha256,
      operations: [{
        kind: 'replace',
        operationId: 'replace-second',
        documentId: second.id,
        expectedDocumentSha256: genericDocumentSha256(second),
        document: { ...second, supersedes: first.id },
        claimIds: [KnowledgeClaimId('policy-current')],
      }],
      claims: [{ ...claim, operationIds: ['replace-second'] }],
    }
    const temporalCases = [
      { ...temporalCase('cycle-before', '2026-01-01T00:00:00.000Z'), requiredDocumentIds: [first.id, second.id] },
      { ...temporalCase('cycle-after', '2027-01-01T00:00:00.000Z'), requiredDocumentIds: [first.id, second.id] },
    ]
    const cycle = await runKnowledgePreflight({
      request: cycleRequest,
      evidence: [fixture.scopedEvidence],
      proposal: cycleProposal,
      proposalText: renderMaintenanceJson(cycleProposal),
      validationCases: temporalCases,
      validationCasesText: renderMaintenanceJsonl(temporalCases),
      baseCorpusText: cycleBaseline,
      readEvidence: async () => fixture.evidenceBytes,
    })
    expect(cycle.preflight.checks.filter(check => check.code === 'supersedes-cycle' && !check.passed)).toHaveLength(2)
  })

  it('requires forbidden coverage for removals', async () => {
    const fixture = preflightFixture()
    const claim = fixture.value.claims[0] as NonNullable<typeof fixture.value.claims[0]>
    const removeProposal: KnowledgeProposal = {
      ...fixture.value,
      operations: [{
        kind: 'remove',
        operationId: 'remove-policy',
        documentId: oldDocument.id,
        expectedDocumentSha256: genericDocumentSha256(oldDocument),
        claimIds: [claim.claimId],
      }],
      claims: [{ ...claim, operationIds: ['remove-policy'] }],
    }
    const forbiddenCase: KnowledgeValidationCase = {
      formatVersion: 1,
      caseId: KnowledgeValidationCaseId('policy-forbidden'),
      category: 'forbidden',
      query: 'What is the policy?',
      maxResults: 5,
      forbiddenDocumentIds: [oldDocument.id],
    }
    const run = (validationCases: readonly KnowledgeValidationCase[]) => runKnowledgePreflight({
      request: fixture.scopedRequest,
      evidence: [fixture.scopedEvidence],
      proposal: removeProposal,
      proposalText: renderMaintenanceJson(removeProposal),
      validationCases,
      validationCasesText: renderMaintenanceJsonl(validationCases),
      baseCorpusText: fixture.baseline,
      readEvidence: async () => fixture.evidenceBytes,
    })
    expect((await run([])).preflight.checks).toContainEqual(expect.objectContaining({
      code: 'forbidden-case-coverage',
      passed: false,
    }))
    expect((await run([forbiddenCase])).preflight.passed).toBe(true)
  })

  it('checks changed validity starts and unknown validation documents', async () => {
    const fixture = preflightFixture()
    const changed = {
      ...fixture.value,
      operations: [{
        ...replacementOperation(),
        document: { ...replacementOperation().document, validFrom: '2026-06-01T00:00:00.000Z' },
      }],
    }
    const cases: KnowledgeValidationCase[] = [
      targetCase(),
      temporalCase('before-start', '2026-05-31T23:59:59.000Z'),
      temporalCase('at-start', '2026-06-01T00:00:00.000Z'),
      {
        formatVersion: 1,
        caseId: KnowledgeValidationCaseId('forbidden-before-start'),
        category: 'temporal',
        query: 'Which policy is forbidden?',
        asOf: '2026-05-31T23:59:59.000Z',
        maxResults: 5,
        forbiddenDocumentIds: [oldDocument.id],
      },
      {
        formatVersion: 1,
        caseId: KnowledgeValidationCaseId('unknown-document'),
        category: 'forbidden',
        query: 'unknown',
        maxResults: 5,
        forbiddenDocumentIds: [KnowledgeDocumentId('unknown')],
      },
    ]
    const result = await runKnowledgePreflight({
      request: fixture.scopedRequest,
      evidence: [fixture.scopedEvidence],
      proposal: changed,
      proposalText: renderMaintenanceJson(changed),
      validationCases: cases,
      validationCasesText: renderMaintenanceJsonl(cases),
      baseCorpusText: fixture.baseline,
      readEvidence: async () => fixture.evidenceBytes,
    })
    expect(result.preflight.checks).toContainEqual(expect.objectContaining({
      code: 'validation-document-reference', subject: 'unknown-document', passed: false,
    }))
  })

  it('records candidate materialization failures without a candidate digest', async () => {
    const fixture = preflightFixture()
    const result = await runKnowledgePreflight({
      request: fixture.scopedRequest,
      evidence: [fixture.scopedEvidence],
      proposal: fixture.value,
      proposalText: fixture.proposalText,
      validationCases: fixture.cases,
      validationCasesText: fixture.validationCasesText,
      baseCorpusText: `${fixture.baseline} `,
      readEvidence: async () => fixture.evidenceBytes,
    })
    expect(result.materialization).toBeUndefined()
    expect(result.preflight.candidateCorpusSha256).toBeUndefined()
    expect(result.preflight.checks).toContainEqual(expect.objectContaining({ code: 'candidate-corpus', passed: false }))
  })
})

describe('preflight CLI', () => {
  async function createCliWorkspace(writeSnapshot: boolean) {
    const root = await mkdtemp(join(tmpdir(), 'knowledge-maintenance-preflight-cli-'))
    temporaryDirectories.push(root)
    const baseline = `${renderGenericKnowledgeDocument(oldDocument)}\n`
    const scopedRequest = { ...request, baseCorpusSha256: maintenanceSha256(baseline) }
    const evidenceBytes = 'Trusted snapshot bytes.\n'
    const scopedEvidence: KnowledgeEvidenceRef = {
      ...evidence,
      kind: 'external-artifact',
      locator: 'evidence/policy.txt',
      sha256: maintenanceSha256(evidenceBytes),
    }
    const cases = [
      targetCase(),
      temporalCase('policy-before-expiry', '2026-12-31T23:59:59.000Z'),
      temporalCase('policy-at-expiry', '2027-01-01T00:00:00.000Z'),
    ]
    const roundDir = join(root, '.knowledge-maintenance', 'changes', changeId, 'rounds', '001')
    await mkdir(join(root, 'knowledge'), { recursive: true })
    await mkdir(join(root, 'evidence'), { recursive: true })
    await mkdir(roundDir, { recursive: true })
    await Promise.all([
      writeFile(join(root, 'maintenance.json'), JSON.stringify({
        formatVersion: 1,
        corpusPath: 'knowledge/corpus.jsonl',
        currentIndexDir: 'index/current',
        cacheRoot: '.cache/maintenance',
        coreValidationCasesPath: 'knowledge/regression.jsonl',
      })),
      writeFile(join(root, 'knowledge', 'corpus.jsonl'), baseline),
      writeFile(join(root, '.knowledge-maintenance', 'changes', changeId, 'request.json'), renderMaintenanceJson(scopedRequest)),
      writeFile(join(root, '.knowledge-maintenance', 'changes', changeId, 'evidence.jsonl'), renderMaintenanceJsonl([scopedEvidence])),
      writeFile(join(roundDir, 'proposal.json'), renderMaintenanceJson(proposal(scopedRequest.baseCorpusSha256))),
      writeFile(join(roundDir, 'validation-cases.jsonl'), renderMaintenanceJsonl(cases)),
    ])
    if (writeSnapshot) await writeFile(join(root, 'evidence', 'policy.txt'), evidenceBytes)
    return { root, roundDir }
  }

  it('writes one immutable report after checking local evidence snapshots', async () => {
    const { root, roundDir } = await createCliWorkspace(true)
    const stdout = sink()
    expect(await runMaintenanceCli([
      'preflight', '--workspace', root, '--change', changeId, '--round', '1',
    ], stdout, sink())).toBe(0)
    expect(JSON.parse(stdout.output)).toMatchObject({ changeId, round: 1, passed: true, failedChecks: 0 })
    expect(parseKnowledgePreflight(await readFile(join(roundDir, 'preflight.json'), 'utf8')).passed).toBe(true)
    const stderr = sink()
    expect(await runMaintenanceCli([
      'preflight', '--workspace', root, '--change', changeId, '--round', '1',
    ], sink(), stderr)).toBe(2)
    expect(stderr.output).toContain('immutable preflight.json')
  })

  it('persists failed checks before returning a non-zero exit', async () => {
    const { root, roundDir } = await createCliWorkspace(false)
    const stderr = sink()
    expect(await runMaintenanceCli([
      'preflight', '--workspace', root, '--change', changeId, '--round', '1',
    ], sink(), stderr)).toBe(2)
    expect(stderr.output).toContain('preflight failed')
    const report = parseKnowledgePreflight(await readFile(join(roundDir, 'preflight.json'), 'utf8'))
    expect(report.passed).toBe(false)
    expect(report.checks).toContainEqual(expect.objectContaining({ code: 'evidence-readable', passed: false }))
  })
})

describe('workspace evidence reader', () => {
  it('reads repository evidence from its commit instead of mutable working-tree bytes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'knowledge-maintenance-evidence-git-'))
    temporaryDirectories.push(root)
    await mkdir(join(root, 'evidence'))
    await writeFile(join(root, 'evidence', 'policy.txt'), 'committed evidence\n')
    execFileSync('git', ['init', '--quiet'], { cwd: root })
    execFileSync('git', ['add', 'evidence/policy.txt'], { cwd: root })
    execFileSync('git', [
      '-c', 'user.name=Test', '-c', 'user.email=test@example.com',
      'commit', '--quiet', '-m', 'fixture',
    ], { cwd: root })
    const revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
    await writeFile(join(root, 'evidence', 'policy.txt'), 'mutable bytes\n')
    const reader = createWorkspaceEvidenceReader(root)
    const bytes = await reader({ ...evidence, locator: 'evidence/policy.txt', revision })
    expect(Buffer.from(bytes).toString('utf8')).toBe('committed evidence\n')
  })

  it('confines local snapshots to the workspace and requires repository revisions', async () => {
    const root = await mkdtemp(join(tmpdir(), 'knowledge-maintenance-evidence-local-'))
    const outside = await mkdtemp(join(tmpdir(), 'knowledge-maintenance-evidence-outside-'))
    temporaryDirectories.push(root, outside)
    await writeFile(join(outside, 'secret.txt'), 'secret\n')
    await symlink(join(outside, 'secret.txt'), join(root, 'escape.txt'))
    const reader = createWorkspaceEvidenceReader(root)
    await expect(reader({ ...evidence, kind: 'external-artifact', locator: join(outside, 'secret.txt') })).rejects.toThrow('relative')
    await expect(reader({ ...evidence, kind: 'external-artifact', locator: 'escape.txt' })).rejects.toThrow('stay within')
    const { revision: ignoredRevision, ...withoutRevision } = evidence
    expect(ignoredRevision).toBeDefined()
    await expect(reader(withoutRevision)).rejects.toThrow('requires a revision')
  })
})
