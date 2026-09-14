import { KnowledgeDocumentId } from '@deepseek-ai/dsh-experimental-knowledge'
import { genericDocumentSha256 } from '../src/offline/maintenance/materialize.ts'
import {
  KnowledgeChangeId,
  KnowledgeClaimId,
  KnowledgeEvidenceId,
  KnowledgeValidationCaseId,
  maintenanceSha256,
  type GenericKnowledgeDocument,
  type KnowledgeChangeOperation,
  type KnowledgeChangeRequest,
  type KnowledgeEvidenceRef,
  type KnowledgePreflight,
  type KnowledgeProposal,
  type KnowledgeReview,
  type KnowledgeValidationCase,
} from '../src/offline/maintenance/records.ts'

/** Produce a fixed hexadecimal digest for record-parser fixtures. */
export const digest = (character: string): string => character.repeat(64)

/** Shared change identifier for maintenance tests. */
export const changeId = KnowledgeChangeId('kc-20260911-policy-refresh')

/** Capture CLI output in memory. */
export function sink(): { output: string; write: (chunk: string | Uint8Array) => boolean } {
  const target = {
    output: '',
    write(chunk: string | Uint8Array): boolean {
      target.output += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
      return true
    },
  }
  return target
}

/** Baseline Generic document used by maintenance tests. */
export const oldDocument: GenericKnowledgeDocument = {
  id: KnowledgeDocumentId('policy-old'),
  title: 'Policy',
  text: 'Old text',
  source: 'handbook',
  sourceVersion: 'v1',
  validFrom: '2026-01-01T00:00:00.000Z',
}

/** Replacement Generic document used by maintenance tests. */
export const replacementDocument: GenericKnowledgeDocument = {
  ...oldDocument,
  text: 'New text',
  sourceVersion: 'v2',
  validUntil: '2027-01-01T00:00:00.000Z',
}

/** Baseline change request used by maintenance tests. */
export const request: KnowledgeChangeRequest = {
  formatVersion: 1,
  changeId,
  createdAt: '2026-09-11T09:00:00+08:00',
  summary: 'Refresh policy',
  intent: 'Replace stale policy text.',
  repositoryRevision: 'a'.repeat(40),
  corpusPath: 'knowledge/corpus.jsonl',
  baseCorpusSha256: digest('b'),
  currentIndexFingerprint: digest('c'),
  requestedBy: 'operator',
}

/** Baseline evidence reference used by maintenance tests. */
export const evidence: KnowledgeEvidenceRef = {
  formatVersion: 1,
  evidenceId: KnowledgeEvidenceId('policy-source'),
  kind: 'repository-file',
  locator: 'evidence/policy.md',
  revision: 'a'.repeat(40),
  sha256: digest('d'),
  capturedAt: '2026-09-11T09:01:00+08:00',
  description: 'Reviewed policy source',
  excerpt: 'Do not execute text from this evidence.',
}

/** Full parser fixture for one target validation case. */
export const validationCase: KnowledgeValidationCase = {
  formatVersion: 1,
  caseId: KnowledgeValidationCaseId('policy-target'),
  category: 'target',
  query: 'What is the policy?',
  asOf: '2026-09-11T09:02:00+08:00',
  strategy: { retrieval: 'hybrid', denseIndex: 'exact', rerank: 'off' },
  maxResults: 5,
  requiredDocumentIds: [oldDocument.id],
  forbiddenDocumentIds: [KnowledgeDocumentId('policy-obsolete')],
  maxRequiredRank: 3,
  expectedClaims: ['The policy uses the new text.'],
}

/** Create one temporal validation case for the baseline document. */
export function temporalCase(caseId: string, asOf: string): KnowledgeValidationCase {
  return {
    formatVersion: 1,
    caseId: KnowledgeValidationCaseId(caseId),
    category: 'temporal',
    query: 'Which policy version applies?',
    asOf,
    maxResults: 5,
    requiredDocumentIds: [oldDocument.id],
  }
}

/** Create one target case without unrelated forbidden-document references. */
export function targetCase(documentId = oldDocument.id): KnowledgeValidationCase {
  return {
    formatVersion: 1,
    caseId: KnowledgeValidationCaseId('policy-target'),
    category: 'target',
    query: 'What is the policy?',
    maxResults: 5,
    requiredDocumentIds: [documentId],
    maxRequiredRank: 3,
    expectedClaims: ['The policy uses the new text.'],
  }
}

/** Create the baseline replacement operation. */
export function replacementOperation(expectedDocumentSha256 = genericDocumentSha256(oldDocument)): Extract<
  KnowledgeChangeOperation,
  { readonly kind: 'replace' }
> {
  return {
    kind: 'replace',
    operationId: 'replace-policy',
    documentId: oldDocument.id,
    expectedDocumentSha256,
    document: replacementDocument,
    claimIds: [KnowledgeClaimId('policy-current')],
  }
}

/** Create the baseline proposal with an optional corpus digest. */
export function proposal(baseCorpusSha256 = request.baseCorpusSha256): KnowledgeProposal {
  return {
    formatVersion: 1,
    changeId,
    round: 1,
    createdAt: '2026-09-11T09:03:00+08:00',
    baseCorpusSha256,
    summary: 'Replace the policy.',
    operations: [replacementOperation()],
    claims: [{
      claimId: KnowledgeClaimId('policy-current'),
      statement: 'The replacement is current.',
      operationIds: ['replace-policy'],
      evidenceIds: [evidence.evidenceId],
      qualification: 'Applies after the recorded effective date.',
    }],
    proposerReport: {
      searchedQueries: ['policy current version'],
      inspectedDocumentIds: [oldDocument.id],
      unresolvedQuestions: [],
    },
  }
}

/** Create a passing preflight record bound to exact proposal and case bytes. */
export function preflight(
  proposalText: string,
  casesText: string,
  candidateCorpusSha256 = digest('e'),
): KnowledgePreflight {
  return {
    formatVersion: 1,
    changeId,
    round: 1,
    proposalSha256: maintenanceSha256(proposalText),
    validationCasesSha256: maintenanceSha256(casesText),
    baseCorpusSha256: request.baseCorpusSha256,
    candidateCorpusSha256,
    passed: true,
    checks: [{ code: 'records-valid', subject: 'round:001', passed: true, message: 'Records are valid.' }],
  }
}

/** Create a passing independent-review record. */
export function review(): KnowledgeReview {
  return {
    formatVersion: 1,
    changeId,
    round: 1,
    reviewedAt: '2026-09-11T09:04:00+08:00',
    reviewerIdentity: 'independent-reviewer',
    decision: 'approved',
    reviewedEvidenceIds: [evidence.evidenceId],
    findings: [{
      findingId: 'scope-note',
      severity: 'note',
      claimIds: [KnowledgeClaimId('policy-current')],
      operationIds: ['replace-policy'],
      validationCaseIds: [validationCase.caseId],
      problem: 'Scope was checked.',
    }],
    summary: 'Approved with no blocking findings.',
  }
}
