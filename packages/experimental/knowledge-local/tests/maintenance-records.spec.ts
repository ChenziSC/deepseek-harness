import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runMaintenanceCli } from '../src/maintenance-cli.ts'
import {
  parseKnowledgeChangeRequest,
  parseKnowledgeEvidenceJsonl,
  parseKnowledgeMaintenanceConfig,
  parseKnowledgeProposal,
  parseKnowledgeValidationCasesJsonl,
} from '../src/offline/maintenance/input-records.ts'
import { renderGenericKnowledgeDocument } from '../src/offline/maintenance/materialize.ts'
import {
  parseKnowledgeApplication,
  parseKnowledgeCandidateValidation,
  parseKnowledgeDecision,
  parseKnowledgePreflight,
  parseKnowledgeReview,
} from '../src/offline/maintenance/output-records.ts'
import {
  maintenanceSha256,
  renderMaintenanceJson,
  renderMaintenanceJsonl,
  type KnowledgeApplication,
  type KnowledgeCandidateValidation,
  type KnowledgeDecision,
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
  replacementDocument,
  request,
  review,
  sink,
  validationCase,
} from './maintenance-test-fixtures.ts'

const temporaryDirectories: string[] = []

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

describe('maintenance input records', () => {
  it('parses strict version-one inputs and applies configuration defaults', () => {
    expect(parseKnowledgeMaintenanceConfig(JSON.stringify({
      formatVersion: 1,
      corpusPath: 'knowledge/corpus.jsonl',
      currentIndexDir: 'index/current',
      cacheRoot: '.cache/maintenance',
      coreValidationCasesPath: 'knowledge/regression.jsonl',
    }))).toMatchObject({ maxReviewRounds: 3, targetMaxRank: 5, maxRecall10Regression: 0.01 })
    expect(parseKnowledgeMaintenanceConfig(JSON.stringify({
      formatVersion: 1,
      corpusPath: 'knowledge/corpus.jsonl',
      currentIndexDir: 'index/current',
      cacheRoot: '.cache/maintenance',
      modelCacheDir: '.cache/models',
      derivedCacheDir: '.cache/derived',
      vectorCacheDir: '.cache/vectors',
      coreValidationCasesPath: 'knowledge/regression.jsonl',
      maxReviewRounds: 5,
      targetMaxRank: 20,
      maxRecall10Regression: 0,
      maxNdcg10Regression: 1,
    }))).toMatchObject({ modelCacheDir: '.cache/models', maxReviewRounds: 5, maxNdcg10Regression: 1 })

    expect(parseKnowledgeChangeRequest(renderMaintenanceJson(request))).toEqual(request)
    expect(parseKnowledgeEvidenceJsonl(renderMaintenanceJsonl([evidence]))).toEqual([evidence])
    expect(parseKnowledgeProposal(renderMaintenanceJson(proposal()))).toEqual(proposal())
    expect(parseKnowledgeValidationCasesJsonl(renderMaintenanceJsonl([validationCase]))).toEqual([validationCase])
  })

  it.each([
    ['config traversal', () => parseKnowledgeMaintenanceConfig(JSON.stringify({
      formatVersion: 1, corpusPath: '../corpus', currentIndexDir: 'index', cacheRoot: 'cache', coreValidationCasesPath: 'cases',
    })), 'must stay within'],
    ['request version', () => parseKnowledgeChangeRequest(JSON.stringify({ ...request, formatVersion: 2 })), 'formatVersion'],
    ['request revision', () => parseKnowledgeChangeRequest(JSON.stringify({ ...request, repositoryRevision: 'main' })), 'commit SHA'],
    ['duplicate evidence', () => parseKnowledgeEvidenceJsonl(renderMaintenanceJsonl([evidence, evidence])), 'duplicates'],
    ['evidence revision', () => parseKnowledgeEvidenceJsonl(`${JSON.stringify({ ...evidence, revision: undefined })}\n`), 'full lowercase commit SHA'],
    ['evidence traversal', () => parseKnowledgeEvidenceJsonl(`${JSON.stringify({ ...evidence, locator: '../secret' })}\n`), 'must stay within'],
    ['replace id', () => parseKnowledgeProposal(JSON.stringify({
      ...proposal(), operations: [{ ...proposal().operations[0], document: { ...replacementDocument, id: 'other' } }],
    })), 'must equal documentId'],
    ['case rank', () => parseKnowledgeValidationCasesJsonl(JSON.stringify({ ...validationCase, maxRequiredRank: 6 })), 'maxResults'],
  ])('rejects invalid %s', (_name, run, message) => {
    expect(run).toThrow(message)
  })
})

describe('maintenance result records', () => {
  it('parses checks, review, decision, validation, and application records', () => {
    const proposalText = renderMaintenanceJson(proposal())
    const casesText = renderMaintenanceJsonl([validationCase])
    const checked = preflight(proposalText, casesText)
    const approved = review()
    const decision: KnowledgeDecision = {
      formatVersion: 1,
      changeId,
      round: 1,
      decision: 'approved',
      proposalSha256: maintenanceSha256(proposalText),
      preflightSha256: maintenanceSha256(renderMaintenanceJson(checked)),
      reviewSha256: maintenanceSha256(renderMaintenanceJson(approved)),
      recordedAt: '2026-09-11T09:05:00+08:00',
    }
    const candidateValidation: KnowledgeCandidateValidation = {
      formatVersion: 1,
      changeId,
      round: 1,
      proposalSha256: decision.proposalSha256,
      decisionSha256: maintenanceSha256(renderMaintenanceJson(decision)),
      validationCasesSha256: maintenanceSha256(casesText),
      candidateCorpusSha256: checked.candidateCorpusSha256 as string,
      currentIndexFingerprint: request.currentIndexFingerprint,
      candidateIndexFingerprint: digest('f'),
      comparisonReportPath: 'kc-20260911-policy-refresh/rounds/001/comparison.json',
      comparisonReportSha256: digest('7'),
      passed: true,
      targetFailures: [],
      forbiddenFailures: [],
      temporalFailures: [],
      criticalRegressionFailures: [],
      currentMetrics: { queryCount: 1, recall10: 1, mrr10: 1, ndcg10: 1, success10: 1 },
      candidateMetrics: { queryCount: 1, recall10: 1, mrr10: 1, ndcg10: 1, success10: 1 },
      buildStatistics: {
        documentCacheHitCount: 1,
        recomputedDocumentCount: 1,
        reusedChunkCount: 2,
        newChunkCount: 1,
        vectorCacheHitCount: 2,
        encodedInputCount: 1,
        embeddingBatchCount: 1,
        hnswRebuilt: true,
      },
    }
    const application: KnowledgeApplication = {
      formatVersion: 1,
      changeId,
      round: 1,
      appliedAt: '2026-09-11T09:06:00+08:00',
      operatorIdentity: 'operator',
      previousCorpusSha256: request.baseCorpusSha256,
      candidateCorpusSha256: candidateValidation.candidateCorpusSha256,
      candidateIndexFingerprint: candidateValidation.candidateIndexFingerprint,
      operationCounts: { added: 0, replaced: 1, removed: 0 },
    }
    expect(parseKnowledgePreflight(renderMaintenanceJson(checked))).toEqual(checked)
    expect(parseKnowledgeReview(renderMaintenanceJson(approved))).toEqual(approved)
    expect(parseKnowledgeDecision(renderMaintenanceJson(decision))).toEqual(decision)
    expect(parseKnowledgeCandidateValidation(renderMaintenanceJson(candidateValidation))).toEqual(candidateValidation)
    expect(parseKnowledgeApplication(renderMaintenanceJson(application))).toEqual(application)
  })

  it('rejects inconsistent summary results', () => {
    const proposalText = renderMaintenanceJson(proposal())
    const casesText = renderMaintenanceJsonl([validationCase])
    expect(() => parseKnowledgePreflight(JSON.stringify({
      ...preflight(proposalText, casesText), passed: true, checks: [{ code: 'failed', subject: 'x', passed: false, message: 'no' }],
    }))).toThrow('must equal')
    expect(() => parseKnowledgeReview(JSON.stringify({
      ...review(), findings: [{ ...review().findings[0], severity: 'blocking' }],
    }))).toThrow('blocking')
  })
})

describe('maintenance state', () => {
  function snapshot(overrides: Partial<KnowledgeChangeSnapshot> = {}): KnowledgeChangeSnapshot {
    return {
      requestText: renderMaintenanceJson(request),
      request,
      evidenceText: renderMaintenanceJsonl([evidence]),
      evidence: [evidence],
      rounds: [],
      ...overrides,
    }
  }

  function roundSnapshot(): KnowledgeRoundSnapshot {
    const value = proposal()
    return { round: 1, proposalText: renderMaintenanceJson(value), proposal: value }
  }

  it('derives progress from immutable record presence', () => {
    expect(deriveKnowledgeChangeState(snapshot(), 3)).toBe('requested')
    const proposed = roundSnapshot()
    expect(deriveKnowledgeChangeState(snapshot({ rounds: [proposed] }), 3)).toBe('proposed')
    const casesText = renderMaintenanceJsonl([validationCase])
    const checked = preflight(proposed.proposalText, casesText)
    const reviewRequested = {
      ...proposed,
      validationCasesText: casesText,
      validationCases: [validationCase],
      preflightText: renderMaintenanceJson(checked),
      preflight: checked,
    }
    expect(deriveKnowledgeChangeState(snapshot({ rounds: [reviewRequested] }), 3)).toBe('review_requested')
    const reviewed = { ...reviewRequested, reviewText: renderMaintenanceJson(review()), review: review() }
    expect(deriveKnowledgeChangeState(snapshot({ rounds: [reviewed] }), 3)).toBe('approved')
  })

  it('loads the same state from the fixed directory layout', async () => {
    const root = await mkdtemp(join(tmpdir(), 'knowledge-maintenance-'))
    temporaryDirectories.push(root)
    const roundDir = join(root, 'rounds', '001')
    await mkdir(roundDir, { recursive: true })
    await Promise.all([
      writeFile(join(root, 'request.json'), renderMaintenanceJson(request)),
      writeFile(join(root, 'evidence.jsonl'), renderMaintenanceJsonl([evidence])),
      writeFile(join(roundDir, 'proposal.json'), renderMaintenanceJson(proposal())),
    ])
    const loaded = await loadKnowledgeChangeSnapshot(root)
    expect(deriveKnowledgeChangeState(loaded, 3)).toBe('proposed')
    expect(loaded.request).toEqual(request)
  })

  it('rejects broken digest and round links', () => {
    const first = roundSnapshot()
    const second = { ...roundSnapshot(), round: 2, proposal: { ...proposal(), round: 2 } }
    expect(() => deriveKnowledgeChangeState(snapshot({ rounds: [first, second] }), 3)).toThrow('did not request changes')
  })
})

describe('maintenance CLI', () => {
  it('reports status and materializes a selected round', async () => {
    const root = await mkdtemp(join(tmpdir(), 'knowledge-maintenance-cli-'))
    temporaryDirectories.push(root)
    const baseline = `${renderGenericKnowledgeDocument(oldDocument)}\n`
    const scopedRequest = { ...request, baseCorpusSha256: maintenanceSha256(baseline) }
    const roundDir = join(root, '.knowledge-maintenance', 'changes', changeId, 'rounds', '001')
    await mkdir(join(root, 'knowledge'), { recursive: true })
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
      writeFile(join(roundDir, 'proposal.json'), renderMaintenanceJson(proposal(scopedRequest.baseCorpusSha256))),
    ])
    const status = sink()
    expect(await runMaintenanceCli(['status', '--workspace', root, '--change', changeId], status, sink())).toBe(0)
    expect(JSON.parse(status.output)).toMatchObject({ changeId, state: 'proposed', round: 1 })
    const materialized = sink()
    expect(await runMaintenanceCli([
      'materialize', '--workspace', root, '--change', changeId, '--round', '1',
    ], materialized, sink())).toBe(0)
    const output = JSON.parse(materialized.output) as { outputDir: string; candidateCorpusSha256: string }
    expect(output.candidateCorpusSha256).toMatch(/^[a-f0-9]{64}$/u)
    expect(await readFile(join(output.outputDir, 'corpus.jsonl'), 'utf8')).toContain('New text')
  })

  it('records one final review decision with immutable digest links', async () => {
    const root = await mkdtemp(join(tmpdir(), 'knowledge-maintenance-decision-cli-'))
    temporaryDirectories.push(root)
    const changeDir = join(root, '.knowledge-maintenance', 'changes', changeId)
    const roundDir = join(changeDir, 'rounds', '001')
    await mkdir(roundDir, { recursive: true })
    const proposalText = renderMaintenanceJson(proposal())
    const casesText = renderMaintenanceJsonl([validationCase])
    const preflightText = renderMaintenanceJson(preflight(proposalText, casesText))
    const reviewText = renderMaintenanceJson(review())
    await Promise.all([
      writeFile(join(root, 'maintenance.json'), JSON.stringify({
        formatVersion: 1,
        corpusPath: 'knowledge/corpus.jsonl',
        currentIndexDir: 'index/current',
        cacheRoot: '.cache/maintenance',
        coreValidationCasesPath: 'knowledge/regression.jsonl',
      })),
      writeFile(join(changeDir, 'request.json'), renderMaintenanceJson(request)),
      writeFile(join(changeDir, 'evidence.jsonl'), renderMaintenanceJsonl([evidence])),
      writeFile(join(roundDir, 'proposal.json'), proposalText),
      writeFile(join(roundDir, 'validation-cases.jsonl'), casesText),
      writeFile(join(roundDir, 'preflight.json'), preflightText),
      writeFile(join(roundDir, 'review.json'), reviewText),
    ])
    const stdout = sink()
    expect(await runMaintenanceCli([
      'record-decision', '--workspace', root, '--change', changeId, '--round', '1',
    ], stdout, sink())).toBe(0)
    expect(JSON.parse(stdout.output)).toMatchObject({ changeId, round: 1, decision: 'approved' })
    expect(parseKnowledgeDecision(await readFile(join(changeDir, 'decision.json'), 'utf8'))).toMatchObject({
      proposalSha256: maintenanceSha256(proposalText),
      preflightSha256: maintenanceSha256(preflightText),
      reviewSha256: maintenanceSha256(reviewText),
    })
    const stderr = sink()
    expect(await runMaintenanceCli([
      'record-decision', '--workspace', root, '--change', changeId, '--round', '1',
    ], sink(), stderr)).toBe(2)
    expect(stderr.output).toContain('immutable decision.json')
  })

  it('keeps failures on stderr with a non-zero exit', async () => {
    const stdout = sink()
    const stderr = sink()
    expect(await runMaintenanceCli(['unknown'], stdout, stderr)).toBe(2)
    expect(stderr.output).toContain('unknown command')
    stderr.output = ''
    expect(await runMaintenanceCli(['status'], stdout, stderr)).toBe(2)
    expect(stderr.output).toContain('--change is required')
  })
})
