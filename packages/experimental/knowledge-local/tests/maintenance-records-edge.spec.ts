import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  parseKnowledgeEvidenceJsonl,
  parseKnowledgeMaintenanceConfig,
  parseKnowledgeProposal,
  parseKnowledgeValidationCasesJsonl,
} from '../src/offline/maintenance/input-records.ts'
import {
  parseKnowledgeCandidateValidation,
  parseKnowledgePreflight,
  parseKnowledgeReview,
} from '../src/offline/maintenance/output-records.ts'
import {
  array,
  boolean,
  boundedNumber,
  candidateBuildStatistics,
  count,
  digest as parseDigest,
  enumeration,
  exactFields,
  instant,
  maintenanceChangeId,
  nonEmptyString,
  operationCounts,
  parseJson,
  record,
  roundNumber,
  simpleIdentifier,
  textString,
  uniqueStrings,
} from '../src/offline/maintenance/record-values.ts'
import {
  KnowledgeClaimId,
  KnowledgeValidationCaseId,
  maintenanceSha256,
  renderMaintenanceJson,
  renderMaintenanceJsonl,
  type KnowledgeApplication,
  type KnowledgeCandidateValidation,
  type KnowledgeDecision,
  type KnowledgeReview,
} from '../src/offline/maintenance/records.ts'
import {
  deriveKnowledgeChangeState,
  loadKnowledgeChangeSnapshot,
  type KnowledgeChangeSnapshot,
  type KnowledgeRoundSnapshot,
} from '../src/offline/maintenance/state.ts'
import {
  changeId,
  digest,
  evidence,
  oldDocument,
  preflight,
  proposal,
  replacementOperation,
  request,
  review,
  validationCase,
} from './maintenance-test-fixtures.ts'

const temporaryDirectories: string[] = []

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

describe('maintenance primitive validation edges', () => {
  it('rejects every primitive input class and accepts boundary values', () => {
    const invalid: readonly (() => unknown)[] = [
      () => simpleIdentifier('Bad', 'id'),
      () => maintenanceChangeId('bad', 'change'),
      () => record(null, 'record'),
      () => record([], 'record'),
      () => { exactFields({ a: 1 }, ['b'], 'fields') },
      () => parseJson('{', 'json'),
      () => nonEmptyString(' ', 'text'),
      () => textString(1, 'text'),
      () => parseDigest('A'.repeat(64), 'digest'),
      () => roundNumber(0, 'round'),
      () => roundNumber(1000, 'round'),
      () => count(-1, 'count'),
      () => operationCounts({ added: -1, replaced: 0, removed: 0 }, 'counts'),
      () => candidateBuildStatistics({
        documentCacheHitCount: 0,
        recomputedDocumentCount: 0,
        reusedChunkCount: 0,
        newChunkCount: 0,
        vectorCacheHitCount: 0,
        encodedInputCount: 0,
        embeddingBatchCount: 0,
        hnswRebuilt: 'no',
      }, 'stats'),
      () => boundedNumber(Number.NaN, 0, 1, 'number'),
      () => boundedNumber(-1, 0, 1, 'number'),
      () => boundedNumber(2, 0, 1, 'number'),
      () => enumeration(1, ['a'], 'enum'),
      () => enumeration('b', ['a'], 'enum'),
      () => array({}, 'array'),
      () => boolean('true', 'boolean'),
      () => instant('not-an-instant', 'instant'),
      () => uniqueStrings(['a', 'a'], 'identifiers'),
    ]
    for (const run of invalid) expect(run).toThrow(TypeError)
    expect(record({ ok: true }, 'record')).toEqual({ ok: true })
    expect(roundNumber(999, 'round')).toBe(999)
    expect(count(0, 'count')).toBe(0)
    expect(boundedNumber(1, 0, 1, 'number')).toBe(1)
    expect(enumeration('a', ['a'], 'enum')).toBe('a')
    expect(array([], 'array')).toEqual([])
    expect(boolean(false, 'boolean')).toBe(false)
  })

  it('covers optional input records and their rejected limits', () => {
    const config = {
      formatVersion: 1,
      corpusPath: 'corpus.jsonl',
      currentIndexDir: 'index',
      cacheRoot: 'cache',
      coreValidationCasesPath: 'cases.jsonl',
    }
    expect(parseKnowledgeMaintenanceConfig(JSON.stringify({ ...config, embeddingBatchSize: 4 })))
      .toMatchObject({ embeddingBatchSize: 4 })
    for (const override of [
      { maxReviewRounds: 0 },
      { maxReviewRounds: 6 },
      { targetMaxRank: 0 },
      { targetMaxRank: 21 },
      { embeddingBatchSize: 0 },
    ]) {
      expect(() => parseKnowledgeMaintenanceConfig(JSON.stringify({ ...config, ...override }))).toThrow(TypeError)
    }

    const external = { ...evidence, kind: 'external-artifact', revision: undefined }
    expect(parseKnowledgeEvidenceJsonl(`${JSON.stringify(external)}\n`)[0]).not.toHaveProperty('revision')

    const add = {
      kind: 'add', operationId: 'add-policy', document: oldDocument, claimIds: ['policy-current'],
    }
    const remove = {
      kind: 'remove', operationId: 'remove-policy', documentId: oldDocument.id,
      expectedDocumentSha256: digest('1'), claimIds: ['policy-current'],
    }
    const base = proposal()
    expect(parseKnowledgeProposal(JSON.stringify({ ...base, operations: [add] })).operations[0]?.kind).toBe('add')
    expect(parseKnowledgeProposal(JSON.stringify({ ...base, operations: [remove] })).operations[0]?.kind).toBe('remove')
    expect(() => parseKnowledgeProposal(JSON.stringify({
      ...base, operations: [{ ...replacementOperation(), claimIds: [] }],
    }))).toThrow('must not be empty')

    expect(() => parseKnowledgeValidationCasesJsonl(JSON.stringify({ ...validationCase, maxResults: 0 })))
      .toThrow('must be positive')
    expect(parseKnowledgeValidationCasesJsonl(JSON.stringify({
      formatVersion: 1,
      caseId: 'agent-check',
      category: 'agent',
      query: 'run scenario',
      maxResults: 1,
      strategy: {},
    }))[0]).toMatchObject({ category: 'agent' })
  })

  it('covers optional output records and rejected summary combinations', () => {
    const proposalText = renderMaintenanceJson(proposal())
    const casesText = renderMaintenanceJsonl([validationCase])
    const failedPreflight = {
      ...preflight(proposalText, casesText),
      candidateCorpusSha256: undefined,
      passed: false,
      checks: [{ code: 'failed', subject: 'candidate', passed: false, message: 'failed' }],
    }
    expect(parseKnowledgePreflight(JSON.stringify(failedPreflight))).not.toHaveProperty('candidateCorpusSha256')
    expect(() => parseKnowledgePreflight(JSON.stringify({
      ...failedPreflight,
      passed: true,
      checks: [{ code: 'passed', subject: 'candidate', passed: true, message: 'passed' }],
    })))
      .toThrow('requires candidateCorpusSha256')

    const reviewed = review()
    const withRequiredChange: KnowledgeReview = {
      ...reviewed,
      decision: 'changes_requested',
      findings: [{ ...reviewed.findings[0]!, severity: 'warning', requiredChange: 'Clarify scope.' }],
    }
    expect(parseKnowledgeReview(renderMaintenanceJson(withRequiredChange)).findings[0])
      .toMatchObject({ requiredChange: 'Clarify scope.' })

    const validation = candidateValidationFixture(proposalText, casesText)
    expect(() => parseKnowledgeCandidateValidation(JSON.stringify({
      ...validation, targetFailures: [validationCase.caseId],
    }))).toThrow('cannot contain failures')
    expect(() => parseKnowledgeCandidateValidation(JSON.stringify({
      ...validation, comparisonReportPath: '../comparison.json',
    }))).toThrow('cache root')
  })
})

function roundFixture(reviewValue: KnowledgeReview = review()): KnowledgeRoundSnapshot {
  const proposalValue = proposal()
  const proposalText = renderMaintenanceJson(proposalValue)
  const casesText = renderMaintenanceJsonl([validationCase])
  const preflightValue = preflight(proposalText, casesText)
  return {
    round: 1,
    proposalText,
    proposal: proposalValue,
    validationCasesText: casesText,
    validationCases: [validationCase],
    preflightText: renderMaintenanceJson(preflightValue),
    preflight: preflightValue,
    reviewText: renderMaintenanceJson(reviewValue),
    review: reviewValue,
  }
}

function decisionFixture(round: KnowledgeRoundSnapshot): KnowledgeDecision {
  return {
    formatVersion: 1,
    changeId,
    round: round.round,
    decision: round.review?.decision === 'rejected' ? 'rejected' : 'approved',
    proposalSha256: maintenanceSha256(round.proposalText),
    preflightSha256: maintenanceSha256(round.preflightText as string),
    reviewSha256: maintenanceSha256(round.reviewText as string),
    recordedAt: '2026-09-11T10:00:00.000Z',
  }
}

function candidateValidationFixture(proposalText: string, casesText: string): KnowledgeCandidateValidation {
  return {
    formatVersion: 1,
    changeId,
    round: 1,
    proposalSha256: maintenanceSha256(proposalText),
    decisionSha256: digest('4'),
    validationCasesSha256: maintenanceSha256(casesText),
    candidateCorpusSha256: digest('e'),
    currentIndexFingerprint: request.currentIndexFingerprint,
    candidateIndexFingerprint: digest('f'),
    comparisonReportPath: 'comparison.json',
    comparisonReportSha256: digest('7'),
    passed: true,
    targetFailures: [],
    forbiddenFailures: [],
    temporalFailures: [],
    criticalRegressionFailures: [],
    currentMetrics: { queryCount: 0, recall10: 0, mrr10: 0, ndcg10: 0, success10: 0 },
    candidateMetrics: { queryCount: 0, recall10: 0, mrr10: 0, ndcg10: 0, success10: 0 },
    buildStatistics: {
      documentCacheHitCount: 1,
      recomputedDocumentCount: 0,
      reusedChunkCount: 1,
      newChunkCount: 0,
      vectorCacheHitCount: 0,
      encodedInputCount: 0,
      embeddingBatchCount: 0,
      hnswRebuilt: false,
    },
  }
}

function completeSnapshot(): KnowledgeChangeSnapshot {
  const round = roundFixture()
  const decision = decisionFixture(round)
  const decisionText = renderMaintenanceJson(decision)
  const validation = {
    ...candidateValidationFixture(round.proposalText, round.validationCasesText as string),
    decisionSha256: maintenanceSha256(decisionText),
  }
  const application: KnowledgeApplication = {
    formatVersion: 1,
    changeId,
    round: 1,
    appliedAt: '2026-09-11T10:01:00.000Z',
    operatorIdentity: 'operator',
    previousCorpusSha256: request.baseCorpusSha256,
    candidateCorpusSha256: validation.candidateCorpusSha256,
    candidateIndexFingerprint: validation.candidateIndexFingerprint,
    operationCounts: { added: 0, replaced: 1, removed: 0 },
  }
  return {
    requestText: renderMaintenanceJson(request),
    request,
    evidenceText: renderMaintenanceJsonl([evidence]),
    evidence: [evidence],
    rounds: [round],
    decisionText,
    decision,
    candidateValidationText: renderMaintenanceJson(validation),
    candidateValidation: validation,
    applicationText: renderMaintenanceJson(application),
    application,
  }
}

describe('maintenance state corruption and terminal states', () => {
  it('derives every terminal state', () => {
    const applied = completeSnapshot()
    expect(deriveKnowledgeChangeState(applied, 3)).toBe('applied')
    const { application: ignoredApplication, applicationText: ignoredApplicationText, ...ready } = applied
    expect(ignoredApplication).toBeDefined()
    expect(ignoredApplicationText).toBeDefined()
    expect(deriveKnowledgeChangeState(ready, 3))
      .toBe('ready_to_apply')
    const { application: ignoredFailedApplication, applicationText: ignoredFailedText, ...failedValidation } = applied
    expect(ignoredFailedApplication).toBeDefined()
    expect(ignoredFailedText).toBeDefined()
    expect(deriveKnowledgeChangeState({
      ...failedValidation,
      candidateValidation: { ...applied.candidateValidation as KnowledgeCandidateValidation, passed: false },
    }, 3)).toBe('candidate_validation_failed')

    const rejectedRound = roundFixture({ ...review(), decision: 'rejected' })
    expect(deriveKnowledgeChangeState({
      requestText: '', request, evidenceText: '', evidence: [], rounds: [rejectedRound],
    }, 3)).toBe('rejected')
    const changesRound = roundFixture({ ...review(), decision: 'changes_requested' })
    expect(deriveKnowledgeChangeState({
      requestText: '', request, evidenceText: '', evidence: [], rounds: [changesRound],
    }, 3)).toBe('changes_requested')
    const reviewed = roundFixture()
    const { review: ignoredReview, reviewText: ignoredReviewText, ...withoutReview } = reviewed
    expect(ignoredReview).toBeDefined()
    expect(ignoredReviewText).toBeDefined()
    const {
      candidateCorpusSha256: ignoredCandidateDigest,
      ...failedPreflight
    } = reviewed.preflight as NonNullable<typeof reviewed.preflight>
    expect(ignoredCandidateDigest).toBeDefined()
    const failed: KnowledgeRoundSnapshot = {
      ...withoutReview,
      preflight: { ...failedPreflight, passed: false, checks: [{ code: 'failed', subject: 'x', passed: false, message: 'failed' }] },
    }
    expect(deriveKnowledgeChangeState({ requestText: '', request, evidenceText: '', evidence: [], rounds: [failed] }, 3))
      .toBe('preflight_failed')

    const decisionRound = roundFixture({ ...review(), decision: 'rejected' })
    const rejectedDecision = decisionFixture(decisionRound)
    expect(deriveKnowledgeChangeState({
      requestText: '', request, evidenceText: '', evidence: [], rounds: [decisionRound],
      decisionText: renderMaintenanceJson(rejectedDecision), decision: rejectedDecision,
    }, 3)).toBe('rejected')
  })

  it('rejects every immutable link mismatch', () => {
    const base = completeSnapshot()
    const round = base.rounds[0] as KnowledgeRoundSnapshot
    const expectCorrupt = (snapshot: KnowledgeChangeSnapshot, message: string) => {
      expect(() => deriveKnowledgeChangeState(snapshot, 3)).toThrow(message)
    }
    expect(() => deriveKnowledgeChangeState(base, 0)).toThrow('maxReviewRounds')
    expect(() => deriveKnowledgeChangeState(base, 6)).toThrow('maxReviewRounds')
    expectCorrupt({ ...base, rounds: [round, { ...round, round: 2 }, { ...round, round: 3 }, { ...round, round: 4 }] }, 'round count')
    expectCorrupt({ ...base, rounds: [{ ...round, round: 2 }] }, 'expected round')
    expectCorrupt({ ...base, rounds: [{ ...round, proposal: { ...round.proposal, changeId: 'kc-20260911-other' as typeof changeId } }] }, 'proposal changeId')
    expectCorrupt({ ...base, rounds: [{ ...round, proposal: { ...round.proposal, round: 2 } }] }, 'proposal records round')
    expectCorrupt({ ...base, rounds: [{ ...round, proposal: { ...round.proposal, baseCorpusSha256: digest('0') } }] }, 'proposal baseline')
    const { validationCases: ignoredCases, ...roundWithoutCases } = round
    expect(ignoredCases).toBeDefined()
    expectCorrupt({ ...base, rounds: [roundWithoutCases] }, 'without validation cases')
    expectCorrupt({ ...base, rounds: [{ ...round, preflight: { ...round.preflight as NonNullable<typeof round.preflight>, round: 2 } }] }, 'preflight identity')
    expectCorrupt({ ...base, rounds: [{ ...round, preflight: { ...round.preflight as NonNullable<typeof round.preflight>, proposalSha256: digest('0') } }] }, 'preflight proposal digest')
    expectCorrupt({ ...base, rounds: [{ ...round, preflight: { ...round.preflight as NonNullable<typeof round.preflight>, validationCasesSha256: digest('0') } }] }, 'validation-case digest')
    expectCorrupt({ ...base, rounds: [{ ...round, preflight: { ...round.preflight as NonNullable<typeof round.preflight>, baseCorpusSha256: digest('0') } }] }, 'preflight baseline')
    expectCorrupt({ ...base, rounds: [{ ...round, preflight: { ...round.preflight as NonNullable<typeof round.preflight>, passed: false } }] }, 'review requires')
    expectCorrupt({ ...base, rounds: [{ ...round, review: { ...round.review as KnowledgeReview, round: 2 } }] }, 'review identity')
    expectCorrupt({ ...base, rounds: [{ ...round, review: { ...round.review as KnowledgeReview, findings: [{
      ...(round.review as KnowledgeReview).findings[0]!, claimIds: [KnowledgeClaimId('unknown')],
    }] } }] }, 'unknown claim')
    expectCorrupt({ ...base, rounds: [{ ...round, review: { ...round.review as KnowledgeReview, findings: [{
      ...(round.review as KnowledgeReview).findings[0]!, operationIds: ['unknown'],
    }] } }] }, 'unknown operation')
    expectCorrupt({ ...base, rounds: [{ ...round, review: { ...round.review as KnowledgeReview, findings: [{
      ...(round.review as KnowledgeReview).findings[0]!, validationCaseIds: [KnowledgeValidationCaseId('unknown')],
    }] } }] }, 'unknown validation case')
    expectCorrupt({ ...base, rounds: [{ ...round, review: { ...round.review as KnowledgeReview, reviewedEvidenceIds: [] } }] }, 'did not read every')

    const { review: ignoredRoundReview, reviewText: ignoredRoundReviewText, ...roundWithoutReview } = round
    expect(ignoredRoundReview).toBeDefined()
    expect(ignoredRoundReviewText).toBeDefined()
    expectCorrupt({ ...base, rounds: [roundWithoutReview] }, 'decision exists without')
    expectCorrupt({ ...base, decision: { ...base.decision as KnowledgeDecision, round: 2 } }, 'decision identity')
    expectCorrupt({ ...base, decision: { ...base.decision as KnowledgeDecision, decision: 'rejected' } }, 'decision does not match')
    expectCorrupt({ ...base, decision: { ...base.decision as KnowledgeDecision, proposalSha256: digest('0') } }, 'decision proposal digest')
    expectCorrupt({ ...base, decision: { ...base.decision as KnowledgeDecision, preflightSha256: digest('0') } }, 'decision preflight digest')
    expectCorrupt({ ...base, decision: { ...base.decision as KnowledgeDecision, reviewSha256: digest('0') } }, 'decision review digest')

    const { decision: ignoredDecision, ...withoutDecision } = base
    expect(ignoredDecision).toBeDefined()
    expectCorrupt(withoutDecision, 'candidate validation requires')
    expectCorrupt({ ...base, candidateValidation: { ...base.candidateValidation as KnowledgeCandidateValidation, round: 2 } }, 'candidate validation identity')
    expectCorrupt({ ...base, candidateValidation: { ...base.candidateValidation as KnowledgeCandidateValidation, proposalSha256: digest('0') } }, 'candidate validation digest links')
    const { candidateValidation: ignoredValidation, ...withoutValidation } = base
    expect(ignoredValidation).toBeDefined()
    expectCorrupt(withoutValidation, 'application requires')
    expectCorrupt({ ...base, application: { ...base.application as KnowledgeApplication, round: 2 } }, 'application identity')
    expectCorrupt({ ...base, application: { ...base.application as KnowledgeApplication, previousCorpusSha256: digest('0') } }, 'application digest links')
  })

  it('requires a changes-requested predecessor for later rounds', () => {
    const first = roundFixture({ ...review(), decision: 'changes_requested' })
    const secondProposal = { ...proposal(), round: 2 }
    const second = { round: 2, proposalText: renderMaintenanceJson(secondProposal), proposal: secondProposal }
    expect(deriveKnowledgeChangeState({
      requestText: '', request, evidenceText: '', evidence: [], rounds: [first, second],
    }, 3)).toBe('proposed')
  })
})

describe('maintenance snapshot filesystem rejection', () => {
  async function rootFixture(): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), 'knowledge-maintenance-state-edge-'))
    temporaryDirectories.push(root)
    await writeFile(join(root, 'request.json'), renderMaintenanceJson(request))
    return root
  }

  it('loads a request without optional files or rounds', async () => {
    const root = await rootFixture()
    await expect(loadKnowledgeChangeSnapshot(root)).resolves.toMatchObject({ rounds: [], evidence: [] })
  })

  it('rejects unexpected files, directories, invalid rounds, and filesystem errors', async () => {
    const unexpected = await rootFixture()
    await writeFile(join(unexpected, 'unexpected'), '')
    await expect(loadKnowledgeChangeSnapshot(unexpected)).rejects.toThrow('unexpected path')

    const wrongDirectory = await rootFixture()
    await rm(join(wrongDirectory, 'request.json'))
    await mkdir(join(wrongDirectory, 'request.json'))
    await expect(loadKnowledgeChangeSnapshot(wrongDirectory)).rejects.toThrow('unexpected directory')

    const invalidRound = await rootFixture()
    await mkdir(join(invalidRound, 'rounds'))
    await writeFile(join(invalidRound, 'rounds', '001'), '')
    await expect(loadKnowledgeChangeSnapshot(invalidRound)).rejects.toThrow('invalid round path')

    const notDirectory = await rootFixture()
    await writeFile(join(notDirectory, 'rounds'), '')
    await expect(loadKnowledgeChangeSnapshot(notDirectory)).rejects.toMatchObject({ code: 'ENOTDIR' })

    const optionalFailure = await rootFixture()
    await symlink('.', join(optionalFailure, 'evidence.jsonl'))
    await expect(loadKnowledgeChangeSnapshot(optionalFailure)).rejects.toThrow()
  })
})
