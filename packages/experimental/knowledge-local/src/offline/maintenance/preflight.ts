/** Deterministic evidence, reference, temporal, and candidate checks for one proposal round. */

import { parseRfc3339Instant } from '../../rfc3339.ts'
import { compareCodePoints } from '../../ordering.ts'
import {
  genericDocumentSha256,
  materializeKnowledgeCorpus,
  parseGenericKnowledgeCorpus,
  type KnowledgeMaterialization,
} from './materialize.ts'
import {
  maintenanceSha256,
  type GenericKnowledgeDocument,
  type KnowledgeChangeOperation,
  type KnowledgeChangeRequest,
  type KnowledgeEvidenceRef,
  type KnowledgePreflight,
  type KnowledgeProposal,
  type KnowledgeValidationCase,
} from './records.ts'

/** Evidence bytes are supplied by the CLI or another authorized snapshot reader. */
export type KnowledgeEvidenceReader = (evidence: KnowledgeEvidenceRef) => Promise<string | Uint8Array>

/** Fully parsed inputs for one deterministic preflight run. */
export interface KnowledgePreflightInput {
  readonly request: KnowledgeChangeRequest
  readonly evidence: readonly KnowledgeEvidenceRef[]
  readonly proposal: KnowledgeProposal
  readonly proposalText: string
  readonly validationCases: readonly KnowledgeValidationCase[]
  readonly validationCasesText: string
  readonly baseCorpusText: string
  readonly readEvidence: KnowledgeEvidenceReader
}

/** Preflight report plus the candidate bytes produced without modifying the source. */
export interface KnowledgePreflightResult {
  readonly preflight: KnowledgePreflight
  readonly materialization?: KnowledgeMaterialization
}

type PreflightCheck = KnowledgePreflight['checks'][number]

function check(code: string, subject: string, passed: boolean, message: string): PreflightCheck {
  return { code, subject, passed, message }
}

function operationDocumentId(operation: KnowledgeChangeOperation): string {
  return operation.kind === 'add' ? operation.document.id : operation.documentId
}

function referenceChecks(input: KnowledgePreflightInput): PreflightCheck[] {
  const checks: PreflightCheck[] = []
  const operations = new Map(input.proposal.operations.map(operation => [operation.operationId, operation]))
  const claims = new Map(input.proposal.claims.map(claim => [claim.claimId as string, claim]))
  const evidence = new Set(input.evidence.map(item => item.evidenceId as string))
  for (const operation of input.proposal.operations) {
    for (const claimId of operation.claimIds) {
      const claim = claims.get(claimId)
      checks.push(check(
        'operation-claim-reference',
        `${operation.operationId}:${claimId}`,
        claim !== undefined && claim.operationIds.includes(operation.operationId),
        claim === undefined
          ? `Operation ${operation.operationId} names missing claim ${claimId}.`
          : `Operation ${operation.operationId} and claim ${claimId} must reference each other.`,
      ))
    }
  }
  for (const claim of input.proposal.claims) {
    for (const operationId of claim.operationIds) {
      const operation = operations.get(operationId)
      checks.push(check(
        'claim-operation-reference',
        `${claim.claimId}:${operationId}`,
        operation !== undefined && operation.claimIds.includes(claim.claimId),
        operation === undefined
          ? `Claim ${claim.claimId} names missing operation ${operationId}.`
          : `Claim ${claim.claimId} and operation ${operationId} must reference each other.`,
      ))
    }
    for (const evidenceId of claim.evidenceIds) {
      checks.push(check(
        'claim-evidence-reference',
        `${claim.claimId}:${evidenceId}`,
        evidence.has(evidenceId),
        evidence.has(evidenceId)
          ? `Claim ${claim.claimId} names readable evidence record ${evidenceId}.`
          : `Claim ${claim.claimId} names missing evidence ${evidenceId}.`,
      ))
    }
  }
  return checks
}

async function evidenceChecks(input: KnowledgePreflightInput): Promise<PreflightCheck[]> {
  const cited = new Set(input.proposal.claims.flatMap(claim => claim.evidenceIds))
  const checks: PreflightCheck[] = []
  for (const evidence of [...input.evidence]
    .filter(item => cited.has(item.evidenceId))
    .sort((left, right) => compareCodePoints(left.evidenceId, right.evidenceId))) {
    try {
      const bytes = await input.readEvidence(evidence)
      const actual = maintenanceSha256(bytes)
      checks.push(check(
        'evidence-digest',
        evidence.evidenceId,
        actual === evidence.sha256,
        actual === evidence.sha256
          ? `Evidence ${evidence.evidenceId} is readable and matches its digest.`
          : `Evidence ${evidence.evidenceId} digest does not match.`,
      ))
    } catch {
      checks.push(check(
        'evidence-readable',
        evidence.evidenceId,
        false,
        `Evidence ${evidence.evidenceId} cannot be read from its recorded locator.`,
      ))
    }
  }
  return checks
}

function supersedesChecks(documents: readonly GenericKnowledgeDocument[]): PreflightCheck[] {
  const byId = new Map(documents.map(document => [document.id as string, document]))
  const checks: PreflightCheck[] = []
  for (const document of documents) {
    if (document.supersedes === undefined) continue
    checks.push(check(
      'supersedes-target',
      document.id,
      byId.has(document.supersedes),
      byId.has(document.supersedes)
        ? `Document ${document.id} supersedes existing document ${document.supersedes}.`
        : `Document ${document.id} supersedes missing document ${document.supersedes}.`,
    ))
  }
  for (const document of documents) {
    const visited = new Set<string>()
    let cursor: GenericKnowledgeDocument | undefined = document
    while (cursor?.supersedes !== undefined) {
      if (visited.has(cursor.id)) {
        checks.push(check('supersedes-cycle', document.id, false, `Document ${document.id} participates in a supersedes cycle.`))
        break
      }
      visited.add(cursor.id)
      cursor = byId.get(cursor.supersedes)
    }
  }
  return checks
}

function caseReferencesDocument(validationCase: KnowledgeValidationCase, documentIds: ReadonlySet<string>): boolean {
  return [
    ...(validationCase.requiredDocumentIds ?? []),
    ...(validationCase.forbiddenDocumentIds ?? []),
  ].some(id => documentIds.has(id))
}

function hasTargetCase(cases: readonly KnowledgeValidationCase[], documentId: string): boolean {
  return cases.some(validationCase => validationCase.category === 'target'
    && validationCase.requiredDocumentIds?.some(id => id === documentId) === true)
}

function hasForbiddenCase(cases: readonly KnowledgeValidationCase[], documentId: string): boolean {
  return cases.some(validationCase => validationCase.category === 'forbidden'
    && validationCase.forbiddenDocumentIds?.some(id => id === documentId) === true)
}

function boundaryCovered(cases: readonly KnowledgeValidationCase[], documentIds: ReadonlySet<string>, boundary: string): boolean {
  const epochMs = parseRfc3339Instant(boundary, 'validity boundary').epochMs
  const times = cases
    .filter(validationCase => validationCase.category === 'temporal'
      && validationCase.asOf !== undefined
      && caseReferencesDocument(validationCase, documentIds))
    .map(validationCase => parseRfc3339Instant(validationCase.asOf as string, 'temporal case asOf').epochMs)
  return times.some(value => value < epochMs) && times.some(value => value >= epochMs)
}

function validationCoverageChecks(
  proposal: KnowledgeProposal,
  cases: readonly KnowledgeValidationCase[],
  baseline: ReadonlyMap<string, GenericKnowledgeDocument>,
): PreflightCheck[] {
  const checks: PreflightCheck[] = []
  for (const operation of proposal.operations) {
    const documentId = operationDocumentId(operation)
    const before = baseline.get(documentId)
    const bodyChanged = operation.kind === 'add'
      || operation.kind === 'replace'
        && before !== undefined
        && (before.text !== operation.document.text || before.title !== operation.document.title)
    if (bodyChanged) {
      const passed = hasTargetCase(cases, documentId)
      checks.push(check('target-case-coverage', operation.operationId, passed, passed
        ? `Operation ${operation.operationId} has a target case.`
        : `Operation ${operation.operationId} requires a target case for ${documentId}.`))
    }
    if (operation.kind === 'remove') {
      const passed = hasForbiddenCase(cases, documentId)
      checks.push(check('forbidden-case-coverage', operation.operationId, passed, passed
        ? `Operation ${operation.operationId} has a forbidden case.`
        : `Operation ${operation.operationId} requires a forbidden case for ${documentId}.`))
      continue
    }
    const after = operation.document
    const temporalIds = new Set([documentId, ...(after.supersedes === undefined ? [] : [after.supersedes])])
    const boundaries = operation.kind === 'replace' && before !== undefined
      ? ([
        ...(before.validFrom === after.validFrom ? [] : [before.validFrom, after.validFrom]),
        ...(before.validUntil === after.validUntil ? [] : [before.validUntil, after.validUntil]),
      ]
        .filter((value): value is string => value !== undefined)
        .filter((value, index, values) => values.indexOf(value) === index))
      : []
    const temporalChanged = operation.kind === 'replace'
      && before !== undefined
      && (before.validFrom !== after.validFrom
        || before.validUntil !== after.validUntil
        || before.supersedes !== after.supersedes)
    if (!temporalChanged) continue
    const enoughCases = cases.filter(validationCase => validationCase.category === 'temporal'
      && caseReferencesDocument(validationCase, temporalIds)).length >= 2
    const boundariesPassed = boundaries.every(boundary => boundaryCovered(cases, temporalIds, boundary))
    const passed = enoughCases && boundariesPassed
    checks.push(check('temporal-case-coverage', operation.operationId, passed, passed
      ? `Operation ${operation.operationId} has temporal cases around each changed boundary.`
      : `Operation ${operation.operationId} requires temporal cases before and at or after each changed boundary.`))
  }
  return checks
}

function operationResultChecks(
  operations: readonly KnowledgeChangeOperation[],
  candidate: readonly GenericKnowledgeDocument[],
): PreflightCheck[] {
  const byId = new Map(candidate.map(document => [document.id as string, document]))
  return operations.map((operation) => {
    const documentId = operationDocumentId(operation)
    const actual = byId.get(documentId)
    const passed = operation.kind === 'remove'
      ? actual === undefined
      : actual !== undefined && genericDocumentSha256(actual) === genericDocumentSha256(operation.document)
    return check(
      'operation-result',
      operation.operationId,
      passed,
      /* v8 ignore next -- materializeKnowledgeCorpus applies the same validated operation list used here. */
      passed
        ? `Operation ${operation.operationId} produced its requested candidate result.`
        : `Operation ${operation.operationId} did not produce its requested candidate result for ${documentId}.`,
    )
  })
}

function validationDocumentChecks(
  cases: readonly KnowledgeValidationCase[],
  baseline: readonly GenericKnowledgeDocument[],
  candidate: readonly GenericKnowledgeDocument[],
): PreflightCheck[] {
  const known = new Set([...baseline, ...candidate].map(document => document.id as string))
  return cases.map((validationCase) => {
    const referenced = [
      ...(validationCase.requiredDocumentIds ?? []),
      ...(validationCase.forbiddenDocumentIds ?? []),
    ]
    const missing = referenced.filter(id => !known.has(id))
    return check(
      'validation-document-reference',
      validationCase.caseId,
      missing.length === 0,
      missing.length === 0
        ? `Validation case ${validationCase.caseId} references known documents.`
        : `Validation case ${validationCase.caseId} names unknown documents: ${missing.join(', ')}.`,
    )
  })
}

/** Run all non-model preflight checks and return a stable report. */
export async function runKnowledgePreflight(input: KnowledgePreflightInput): Promise<KnowledgePreflightResult> {
  const checks: PreflightCheck[] = []
  checks.push(check(
    'request-proposal-identity',
    `round:${String(input.proposal.round).padStart(3, '0')}`,
    input.request.changeId === input.proposal.changeId
      && input.request.baseCorpusSha256 === input.proposal.baseCorpusSha256,
    'Request and proposal must name the same change and baseline corpus.',
  ))
  checks.push(...referenceChecks(input))
  checks.push(...await evidenceChecks(input))
  let materialization: KnowledgeMaterialization | undefined
  try {
    materialization = materializeKnowledgeCorpus(input.baseCorpusText, input.request, input.proposal)
    checks.push(check('candidate-corpus', input.request.corpusPath, true, 'Candidate corpus materialized and reparsed successfully.'))
  } catch (error) {
    checks.push(check(
      'candidate-corpus',
      input.request.corpusPath,
      false,
      /* v8 ignore next -- maintenance materialization rejects with Error subclasses only. */
      error instanceof Error ? error.message : String(error),
    ))
  }
  if (materialization !== undefined) {
    const baseline = parseGenericKnowledgeCorpus(input.baseCorpusText, input.request.corpusPath)
    const candidate = parseGenericKnowledgeCorpus(materialization.corpusText, 'candidate corpus')
    checks.push(...operationResultChecks(input.proposal.operations, candidate))
    checks.push(...supersedesChecks(candidate))
    checks.push(...validationDocumentChecks(input.validationCases, baseline, candidate))
    checks.push(...validationCoverageChecks(
      input.proposal,
      input.validationCases,
      new Map(baseline.map(document => [document.id as string, document])),
    ))
  }
  checks.sort((left, right) => {
    const byCode = compareCodePoints(left.code, right.code)
    return byCode === 0 ? compareCodePoints(left.subject, right.subject) : byCode
  })
  const passed = checks.every(entry => entry.passed)
  return {
    preflight: {
      formatVersion: 1,
      changeId: input.request.changeId,
      round: input.proposal.round,
      proposalSha256: maintenanceSha256(input.proposalText),
      validationCasesSha256: maintenanceSha256(input.validationCasesText),
      baseCorpusSha256: input.request.baseCorpusSha256,
      ...(materialization === undefined ? {} : { candidateCorpusSha256: materialization.candidateCorpusSha256 }),
      passed,
      checks,
    },
    ...(materialization === undefined ? {} : { materialization }),
  }
}
