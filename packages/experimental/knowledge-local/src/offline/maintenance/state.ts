/** Filesystem loading and state derivation for one append-only maintenance change. */

import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  parseKnowledgeChangeRequest,
  parseKnowledgeEvidenceJsonl,
  parseKnowledgeProposal,
  parseKnowledgeValidationCasesJsonl,
} from './input-records.ts'
import {
  parseKnowledgeApplication,
  parseKnowledgeCandidateValidation,
  parseKnowledgeDecision,
  parseKnowledgePreflight,
  parseKnowledgeReview,
} from './output-records.ts'
import {
  maintenanceSha256,
  type KnowledgeApplication,
  type KnowledgeCandidateValidation,
  type KnowledgeChangeRequest,
  type KnowledgeDecision,
  type KnowledgeEvidenceRef,
  type KnowledgePreflight,
  type KnowledgeProposal,
  type KnowledgeReview,
  type KnowledgeValidationCase,
} from './records.ts'

/** Legal progress states derived from immutable maintenance files. */
export type KnowledgeChangeState =
  | 'requested'
  | 'proposed'
  | 'preflight_failed'
  | 'review_requested'
  | 'changes_requested'
  | 'approved'
  | 'rejected'
  | 'candidate_validation_failed'
  | 'ready_to_apply'
  | 'applied'

/** Exact bytes and parsed records for one proposal round. */
export interface KnowledgeRoundSnapshot {
  readonly round: number
  readonly proposalText: string
  readonly proposal: KnowledgeProposal
  readonly validationCasesText?: string
  readonly validationCases?: readonly KnowledgeValidationCase[]
  readonly preflightText?: string
  readonly preflight?: KnowledgePreflight
  readonly reviewText?: string
  readonly review?: KnowledgeReview
}

/** Exact bytes and parsed records used to derive one change state. */
export interface KnowledgeChangeSnapshot {
  readonly requestText: string
  readonly request: KnowledgeChangeRequest
  readonly evidenceText: string
  readonly evidence: readonly KnowledgeEvidenceRef[]
  readonly rounds: readonly KnowledgeRoundSnapshot[]
  readonly decisionText?: string
  readonly decision?: KnowledgeDecision
  readonly candidateValidationText?: string
  readonly candidateValidation?: KnowledgeCandidateValidation
  readonly applicationText?: string
  readonly application?: KnowledgeApplication
}

function corrupt(message: string): never {
  throw new TypeError(`knowledge-maintenance: change records are inconsistent: ${message}`)
}

function validateRound(snapshot: KnowledgeChangeSnapshot, entry: KnowledgeRoundSnapshot, previous?: KnowledgeRoundSnapshot): void {
  const { request } = snapshot
  if (entry.proposal.changeId !== request.changeId) corrupt(`round ${entry.round} proposal changeId does not match request`)
  if (entry.proposal.round !== entry.round) corrupt(`round ${entry.round} proposal records round ${entry.proposal.round}`)
  if (entry.proposal.baseCorpusSha256 !== request.baseCorpusSha256) corrupt(`round ${entry.round} proposal baseline does not match request`)
  if (previous !== undefined && previous.review?.decision !== 'changes_requested') {
    corrupt(`round ${entry.round} follows a round that did not request changes`)
  }
  if (entry.validationCases === undefined && (entry.preflight !== undefined || entry.review !== undefined)) {
    corrupt(`round ${entry.round} has checks or review without validation cases`)
  }
  if (entry.preflight !== undefined) {
    if (entry.preflight.changeId !== request.changeId || entry.preflight.round !== entry.round) {
      corrupt(`round ${entry.round} preflight identity does not match`)
    }
    if (entry.preflight.proposalSha256 !== maintenanceSha256(entry.proposalText)) {
      corrupt(`round ${entry.round} preflight proposal digest does not match`)
    }
    if (entry.preflight.validationCasesSha256 !== maintenanceSha256(entry.validationCasesText as string)) {
      corrupt(`round ${entry.round} preflight validation-case digest does not match`)
    }
    if (entry.preflight.baseCorpusSha256 !== request.baseCorpusSha256) {
      corrupt(`round ${entry.round} preflight baseline does not match request`)
    }
  }
  if (entry.review !== undefined) {
    if (entry.preflight?.passed !== true) corrupt(`round ${entry.round} review requires a passing preflight`)
    if (entry.review.changeId !== request.changeId || entry.review.round !== entry.round) {
      corrupt(`round ${entry.round} review identity does not match`)
    }
    const claims = new Set(entry.proposal.claims.map(claim => claim.claimId))
    const operations = new Set(entry.proposal.operations.map(operation => operation.operationId))
    const cases = new Set(entry.validationCases?.map(validationCase => validationCase.caseId))
    for (const finding of entry.review.findings) {
      if (finding.claimIds.some(id => !claims.has(id))) corrupt(`review finding ${finding.findingId} names an unknown claim`)
      if (finding.operationIds.some(id => !operations.has(id))) corrupt(`review finding ${finding.findingId} names an unknown operation`)
      if (finding.validationCaseIds.some(id => !cases.has(id))) corrupt(`review finding ${finding.findingId} names an unknown validation case`)
    }
    if (entry.review.decision === 'approved') {
      const requiredEvidence = new Set(entry.proposal.claims.flatMap(claim => claim.evidenceIds))
      const reviewedEvidence = new Set(entry.review.reviewedEvidenceIds)
      if ([...requiredEvidence].some(id => !reviewedEvidence.has(id))) {
        corrupt(`round ${entry.round} approved review did not read every cited evidence item`)
      }
    }
  }
}

/** Validate all record links and derive the current workflow state. */
export function deriveKnowledgeChangeState(
  snapshot: KnowledgeChangeSnapshot,
  maxReviewRounds: number,
): KnowledgeChangeState {
  if (!Number.isSafeInteger(maxReviewRounds) || maxReviewRounds < 1 || maxReviewRounds > 5) {
    throw new TypeError('knowledge-maintenance: maxReviewRounds must be from 1 through 5')
  }
  if (snapshot.rounds.length > maxReviewRounds) corrupt(`round count exceeds configured maximum ${maxReviewRounds}`)
  for (const [index, entry] of snapshot.rounds.entries()) {
    const expected = index + 1
    if (entry.round !== expected) corrupt(`expected round ${expected} but found ${entry.round}`)
    validateRound(snapshot, entry, snapshot.rounds[index - 1])
  }
  const finalRound = snapshot.rounds.at(-1)
  if (snapshot.decision !== undefined) {
    if (finalRound?.review === undefined) corrupt('decision exists without a final review')
    if (snapshot.decision.changeId !== snapshot.request.changeId || snapshot.decision.round !== finalRound.round) {
      corrupt('decision identity does not match the final round')
    }
    if (snapshot.decision.decision !== finalRound.review.decision) corrupt('decision does not match final review')
    if (snapshot.decision.proposalSha256 !== maintenanceSha256(finalRound.proposalText)) {
      corrupt('decision proposal digest does not match')
    }
    if (snapshot.decision.preflightSha256 !== maintenanceSha256(finalRound.preflightText as string)) {
      corrupt('decision preflight digest does not match')
    }
    if (snapshot.decision.reviewSha256 !== maintenanceSha256(finalRound.reviewText as string)) {
      corrupt('decision review digest does not match')
    }
  }
  if (snapshot.candidateValidation !== undefined) {
    const validation = snapshot.candidateValidation
    if (snapshot.decision?.decision !== 'approved' || finalRound?.preflight?.passed !== true) {
      corrupt('candidate validation requires an approved decision and passing preflight')
    }
    if (validation.changeId !== snapshot.request.changeId || validation.round !== finalRound.round) {
      corrupt('candidate validation identity does not match the final round')
    }
    if (validation.proposalSha256 !== maintenanceSha256(finalRound.proposalText)
      || validation.decisionSha256 !== maintenanceSha256(snapshot.decisionText as string)
      || validation.validationCasesSha256 !== maintenanceSha256(finalRound.validationCasesText as string)
      || validation.candidateCorpusSha256 !== finalRound.preflight.candidateCorpusSha256
      || validation.currentIndexFingerprint !== snapshot.request.currentIndexFingerprint) {
      corrupt('candidate validation digest links do not match')
    }
  }
  if (snapshot.application !== undefined) {
    const application = snapshot.application
    if (snapshot.candidateValidation?.passed !== true || finalRound === undefined) {
      corrupt('application requires a passing candidate validation')
    }
    if (application.changeId !== snapshot.request.changeId || application.round !== finalRound.round) {
      corrupt('application identity does not match the final round')
    }
    if (application.previousCorpusSha256 !== snapshot.request.baseCorpusSha256
      || application.candidateCorpusSha256 !== snapshot.candidateValidation.candidateCorpusSha256
      || application.candidateIndexFingerprint !== snapshot.candidateValidation.candidateIndexFingerprint) {
      corrupt('application digest links do not match')
    }
    return 'applied'
  }
  if (snapshot.candidateValidation !== undefined) {
    return snapshot.candidateValidation.passed ? 'ready_to_apply' : 'candidate_validation_failed'
  }
  if (snapshot.decision?.decision === 'rejected') return 'rejected'
  if (snapshot.decision?.decision === 'approved') return 'approved'
  if (finalRound === undefined) return 'requested'
  if (finalRound.review?.decision === 'rejected') return 'rejected'
  if (finalRound.review?.decision === 'approved') return 'approved'
  if (finalRound.review?.decision === 'changes_requested') return 'changes_requested'
  if (finalRound.preflight !== undefined) return finalRound.preflight.passed ? 'review_requested' : 'preflight_failed'
  return 'proposed'
}

async function optionalFile(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

async function assertEntries(path: string, allowed: ReadonlySet<string>): Promise<string[]> {
  const entries = await readdir(path, { withFileTypes: true })
  for (const entry of entries) {
    if (!allowed.has(entry.name)) corrupt(`unexpected path ${join(path, entry.name)}`)
  }
  return entries.filter(entry => entry.isDirectory()).map(entry => entry.name)
}

/** Load and validate one change directory without consulting mutable status files. */
export async function loadKnowledgeChangeSnapshot(changeDir: string): Promise<KnowledgeChangeSnapshot> {
  const directories = await assertEntries(
    changeDir,
    new Set(['request.json', 'evidence.jsonl', 'rounds', 'decision.json', 'candidate-validation.json', 'application.json']),
  )
  if (directories.some(name => name !== 'rounds')) corrupt(`unexpected directory in ${changeDir}`)
  const requestText = await readFile(join(changeDir, 'request.json'), 'utf8')
  const evidenceText = await optionalFile(join(changeDir, 'evidence.jsonl')) ?? ''
  const roundsRoot = join(changeDir, 'rounds')
  let roundNames: string[] = []
  try {
    roundNames = (await readdir(roundsRoot, { withFileTypes: true })).map((entry) => {
      if (!entry.isDirectory() || !/^\d{3}$/u.test(entry.name)) corrupt(`invalid round path ${join(roundsRoot, entry.name)}`)
      return entry.name
    }).sort()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const rounds: KnowledgeRoundSnapshot[] = []
  for (const roundName of roundNames) {
    const roundDir = join(roundsRoot, roundName)
    await assertEntries(roundDir, new Set(['proposal.json', 'validation-cases.jsonl', 'preflight.json', 'review.json']))
    const proposalText = await readFile(join(roundDir, 'proposal.json'), 'utf8')
    const validationCasesText = await optionalFile(join(roundDir, 'validation-cases.jsonl'))
    const preflightText = await optionalFile(join(roundDir, 'preflight.json'))
    const reviewText = await optionalFile(join(roundDir, 'review.json'))
    rounds.push({
      round: Number(roundName),
      proposalText,
      proposal: parseKnowledgeProposal(proposalText),
      ...(validationCasesText === undefined
        ? {}
        : { validationCasesText, validationCases: parseKnowledgeValidationCasesJsonl(validationCasesText) }),
      ...(preflightText === undefined ? {} : { preflightText, preflight: parseKnowledgePreflight(preflightText) }),
      ...(reviewText === undefined ? {} : { reviewText, review: parseKnowledgeReview(reviewText) }),
    })
  }
  const decisionText = await optionalFile(join(changeDir, 'decision.json'))
  const candidateValidationText = await optionalFile(join(changeDir, 'candidate-validation.json'))
  const applicationText = await optionalFile(join(changeDir, 'application.json'))
  return {
    requestText,
    request: parseKnowledgeChangeRequest(requestText),
    evidenceText,
    evidence: parseKnowledgeEvidenceJsonl(evidenceText),
    rounds,
    ...(decisionText === undefined ? {} : { decisionText, decision: parseKnowledgeDecision(decisionText) }),
    ...(candidateValidationText === undefined
      ? {}
      : { candidateValidationText, candidateValidation: parseKnowledgeCandidateValidation(candidateValidationText) }),
    ...(applicationText === undefined ? {} : { applicationText, application: parseKnowledgeApplication(applicationText) }),
  }
}
