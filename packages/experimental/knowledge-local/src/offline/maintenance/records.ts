/** Versioned records for the offline auditable knowledge-maintenance workflow. */

import { createHash } from 'node:crypto'
import type { Branded } from '@deepseek-ai/dsh-brand'
import type {
  KnowledgeDocumentId,
  KnowledgeSearchStrategy,
} from '@deepseek-ai/dsh-experimental-knowledge'

/** Current on-disk format for all knowledge-maintenance records. */
export const KNOWLEDGE_MAINTENANCE_FORMAT_VERSION = 1 as const

/** Stable identifier for one auditable knowledge change. */
export type KnowledgeChangeId = Branded<'KnowledgeChangeId'>
/** Stable identifier for one evidence item within a change. */
export type KnowledgeEvidenceId = Branded<'KnowledgeEvidenceId'>
/** Stable identifier for one claim within a change. */
export type KnowledgeClaimId = Branded<'KnowledgeClaimId'>
/** Stable identifier for one validation case within a change. */
export type KnowledgeValidationCaseId = Branded<'KnowledgeValidationCaseId'>

/** Convert a validated change identifier to its nominal type. */
export function KnowledgeChangeId(value: string): KnowledgeChangeId {
  return value as KnowledgeChangeId
}

/** Convert a validated evidence identifier to its nominal type. */
export function KnowledgeEvidenceId(value: string): KnowledgeEvidenceId {
  return value as KnowledgeEvidenceId
}

/** Convert a validated claim identifier to its nominal type. */
export function KnowledgeClaimId(value: string): KnowledgeClaimId {
  return value as KnowledgeClaimId
}

/** Convert a validated validation-case identifier to its nominal type. */
export function KnowledgeValidationCaseId(value: string): KnowledgeValidationCaseId {
  return value as KnowledgeValidationCaseId
}

/** Common version field carried by every durable maintenance record. */
export interface VersionedMaintenanceRecord {
  readonly formatVersion: typeof KNOWLEDGE_MAINTENANCE_FORMAT_VERSION
}

/** Validated maintenance-workspace configuration. */
export interface KnowledgeMaintenanceConfig extends VersionedMaintenanceRecord {
  readonly corpusPath: string
  readonly currentIndexDir: string
  readonly cacheRoot: string
  readonly modelCacheDir?: string
  readonly derivedCacheDir?: string
  readonly vectorCacheDir?: string
  readonly coreValidationCasesPath: string
  readonly embeddingBatchSize: number
  readonly maxReviewRounds: number
  readonly targetMaxRank: number
  readonly maxRecall10Regression: number
  readonly maxNdcg10Regression: number
}

/** Immutable request that freezes the source corpus and current index. */
export interface KnowledgeChangeRequest extends VersionedMaintenanceRecord {
  readonly changeId: KnowledgeChangeId
  readonly createdAt: string
  readonly summary: string
  readonly intent: string
  readonly repositoryRevision: string
  readonly corpusPath: string
  readonly baseCorpusSha256: string
  readonly currentIndexFingerprint: string
  readonly requestedBy: string
}

/** Immutable reference to evidence stored outside the maintenance record. */
export interface KnowledgeEvidenceRef extends VersionedMaintenanceRecord {
  readonly evidenceId: KnowledgeEvidenceId
  readonly kind: 'repository-file' | 'external-artifact' | 'conversation' | 'tool-result'
  readonly locator: string
  readonly revision?: string
  readonly sha256: string
  readonly capturedAt: string
  readonly description: string
  readonly excerpt?: string
}

/** Canonical writable document fields accepted by the Generic JSONL corpus. */
export interface GenericKnowledgeDocument {
  readonly id: KnowledgeDocumentId
  readonly text: string
  readonly title?: string
  readonly source?: string
  readonly sourceVersion?: string
  readonly validFrom?: string
  readonly validUntil?: string
  readonly supersedes?: KnowledgeDocumentId
}

/** One evidence-backed assertion made by a proposal. */
export interface KnowledgeClaim {
  readonly claimId: KnowledgeClaimId
  readonly statement: string
  readonly operationIds: readonly string[]
  readonly evidenceIds: readonly KnowledgeEvidenceId[]
  readonly qualification?: string
}

/** One atomic corpus mutation proposed for a single document. */
export type KnowledgeChangeOperation =
  | {
    readonly kind: 'add'
    readonly operationId: string
    readonly document: GenericKnowledgeDocument
    readonly claimIds: readonly KnowledgeClaimId[]
  }
  | {
    readonly kind: 'replace'
    readonly operationId: string
    readonly documentId: KnowledgeDocumentId
    readonly expectedDocumentSha256: string
    readonly document: GenericKnowledgeDocument
    readonly claimIds: readonly KnowledgeClaimId[]
  }
  | {
    readonly kind: 'remove'
    readonly operationId: string
    readonly documentId: KnowledgeDocumentId
    readonly expectedDocumentSha256: string
    readonly claimIds: readonly KnowledgeClaimId[]
  }

/** One append-only proposal round. */
export interface KnowledgeProposal extends VersionedMaintenanceRecord {
  readonly changeId: KnowledgeChangeId
  readonly round: number
  readonly createdAt: string
  readonly baseCorpusSha256: string
  readonly summary: string
  readonly operations: readonly KnowledgeChangeOperation[]
  readonly claims: readonly KnowledgeClaim[]
  readonly proposerReport: {
    readonly searchedQueries: readonly string[]
    readonly inspectedDocumentIds: readonly KnowledgeDocumentId[]
    readonly unresolvedQuestions: readonly string[]
  }
}

/** One deterministic query used to validate the candidate index. */
export interface KnowledgeValidationCase extends VersionedMaintenanceRecord {
  readonly caseId: KnowledgeValidationCaseId
  readonly category: 'target' | 'forbidden' | 'temporal' | 'regression' | 'agent'
  readonly query: string
  readonly asOf?: string
  readonly strategy?: KnowledgeSearchStrategy
  readonly maxResults: number
  readonly requiredDocumentIds?: readonly KnowledgeDocumentId[]
  readonly forbiddenDocumentIds?: readonly KnowledgeDocumentId[]
  readonly maxRequiredRank?: number
  readonly expectedClaims?: readonly string[]
}

/** One deterministic preflight result. */
export interface KnowledgePreflight extends VersionedMaintenanceRecord {
  readonly changeId: KnowledgeChangeId
  readonly round: number
  readonly proposalSha256: string
  readonly validationCasesSha256: string
  readonly baseCorpusSha256: string
  readonly candidateCorpusSha256?: string
  readonly passed: boolean
  readonly checks: readonly {
    readonly code: string
    readonly subject: string
    readonly passed: boolean
    readonly message: string
  }[]
}

/** One issue recorded by an independent Reviewer. */
export interface KnowledgeReviewFinding {
  readonly findingId: string
  readonly severity: 'blocking' | 'warning' | 'note'
  readonly claimIds: readonly KnowledgeClaimId[]
  readonly operationIds: readonly string[]
  readonly validationCaseIds: readonly KnowledgeValidationCaseId[]
  readonly problem: string
  readonly requiredChange?: string
}

/** Independent review of one completed proposal round. */
export interface KnowledgeReview extends VersionedMaintenanceRecord {
  readonly changeId: KnowledgeChangeId
  readonly round: number
  readonly reviewedAt: string
  readonly reviewerIdentity: string
  readonly decision: 'approved' | 'changes_requested' | 'rejected'
  readonly reviewedEvidenceIds: readonly KnowledgeEvidenceId[]
  readonly findings: readonly KnowledgeReviewFinding[]
  readonly summary: string
}

/** Immutable final decision bound to the reviewed round bytes. */
export interface KnowledgeDecision extends VersionedMaintenanceRecord {
  readonly changeId: KnowledgeChangeId
  readonly round: number
  readonly decision: 'approved' | 'rejected'
  readonly proposalSha256: string
  readonly preflightSha256: string
  readonly reviewSha256: string
  readonly recordedAt: string
}

/** Aggregate document-level retrieval metrics for one index. */
export interface KnowledgeEvaluationMetrics {
  readonly queryCount: number
  readonly recall10: number
  readonly mrr10: number
  readonly ndcg10: number
  readonly success10: number
}

/** Cache and build evidence retained for one candidate index. */
export interface KnowledgeCandidateBuildStatistics {
  readonly documentCacheHitCount: number
  readonly recomputedDocumentCount: number
  readonly reusedChunkCount: number
  readonly newChunkCount: number
  readonly vectorCacheHitCount: number
  readonly encodedInputCount: number
  readonly embeddingBatchCount: number
  readonly hnswRebuilt: boolean
}

/** Final Current/Candidate comparison record for an approved round. */
export interface KnowledgeCandidateValidation extends VersionedMaintenanceRecord {
  readonly changeId: KnowledgeChangeId
  readonly round: number
  readonly proposalSha256: string
  readonly decisionSha256: string
  readonly validationCasesSha256: string
  readonly candidateCorpusSha256: string
  readonly currentIndexFingerprint: string
  readonly candidateIndexFingerprint: string
  readonly comparisonReportPath: string
  readonly comparisonReportSha256: string
  readonly passed: boolean
  readonly targetFailures: readonly KnowledgeValidationCaseId[]
  readonly forbiddenFailures: readonly KnowledgeValidationCaseId[]
  readonly temporalFailures: readonly KnowledgeValidationCaseId[]
  readonly criticalRegressionFailures: readonly KnowledgeValidationCaseId[]
  readonly currentMetrics: KnowledgeEvaluationMetrics
  readonly candidateMetrics: KnowledgeEvaluationMetrics
  readonly buildStatistics: KnowledgeCandidateBuildStatistics
}

/** Successful application of one validated candidate corpus. */
export interface KnowledgeApplication extends VersionedMaintenanceRecord {
  readonly changeId: KnowledgeChangeId
  readonly round: number
  readonly appliedAt: string
  readonly operatorIdentity: string
  readonly previousCorpusSha256: string
  readonly candidateCorpusSha256: string
  readonly candidateIndexFingerprint: string
  readonly operationCounts: {
    readonly added: number
    readonly replaced: number
    readonly removed: number
  }
}

/** Serialize a validated record with stable indentation and one trailing newline. */
export function renderMaintenanceJson(value: VersionedMaintenanceRecord): string {
  return `${JSON.stringify(value, null, 2)}\n`
}

/** Serialize validated records as stable JSONL with one trailing newline. */
export function renderMaintenanceJsonl(values: readonly VersionedMaintenanceRecord[]): string {
  return values.length === 0 ? '' : `${values.map(value => JSON.stringify(value)).join('\n')}\n`
}

/** Compute the exact-byte SHA-256 identity used to bind immutable records. */
export function maintenanceSha256(text: string | Uint8Array): string {
  return createHash('sha256').update(text).digest('hex')
}
