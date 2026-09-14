/** Strict parsers for deterministic checks, reviews, decisions, validations, and applications. */

import { isAbsolute, normalize, sep } from 'node:path'
import {
  array,
  boolean,
  boundedNumber,
  candidateBuildStatistics,
  count,
  digest,
  enumeration,
  exactFields,
  exactOptionalFields,
  instant,
  maintenanceChangeId,
  maintenanceVersion,
  nonEmptyString,
  operationCounts,
  parseJson,
  record,
  roundNumber,
  simpleIdentifier,
  uniqueStrings,
} from './record-values.ts'
import {
  KnowledgeClaimId,
  KnowledgeEvidenceId,
  KnowledgeValidationCaseId,
  type KnowledgeApplication,
  type KnowledgeCandidateValidation,
  type KnowledgeDecision,
  type KnowledgeEvaluationMetrics,
  type KnowledgePreflight,
  type KnowledgeReview,
  type KnowledgeReviewFinding,
} from './records.ts'

function idArray<T extends string>(
  value: unknown,
  subject: string,
  convert: (id: string) => T,
): readonly T[] {
  const values = array(value, subject).map((entry, index) => {
    return convert(simpleIdentifier(entry, `${subject}[${index}]`))
  })
  uniqueStrings(values, subject)
  return values
}

function relativePath(value: unknown, subject: string): string {
  const path = nonEmptyString(value, subject)
  const normalized = normalize(path)
  if (isAbsolute(path) || normalized === '..' || normalized.startsWith(`..${sep}`)) {
    throw new TypeError(`knowledge-maintenance: ${subject} must stay within the configured cache root`)
  }
  return path
}

/** Parse one preflight.json record and verify its summary result. */
export function parseKnowledgePreflight(text: string): KnowledgePreflight {
  const subject = 'preflight'
  const item = record(parseJson(text, subject), subject)
  exactOptionalFields(
    item,
    [
      'formatVersion', 'changeId', 'round', 'proposalSha256', 'validationCasesSha256', 'baseCorpusSha256',
      'passed', 'checks',
    ],
    ['candidateCorpusSha256'],
    subject,
  )
  maintenanceVersion(item, subject)
  const checks = array(item['checks'], `${subject}.checks`).map((value, index) => {
    const checkSubject = `${subject}.checks[${index}]`
    const check = record(value, checkSubject)
    exactFields(check, ['code', 'subject', 'passed', 'message'], checkSubject)
    return {
      code: simpleIdentifier(check['code'], `${checkSubject}.code`),
      subject: nonEmptyString(check['subject'], `${checkSubject}.subject`),
      passed: boolean(check['passed'], `${checkSubject}.passed`),
      message: nonEmptyString(check['message'], `${checkSubject}.message`),
    }
  })
  uniqueStrings(checks.map(check => `${check.code}:${check.subject}`), `${subject} check identities`)
  const passed = boolean(item['passed'], `${subject}.passed`)
  if (passed !== checks.every(check => check.passed)) {
    throw new TypeError('knowledge-maintenance: preflight.passed must equal the result of all checks')
  }
  if (passed && item['candidateCorpusSha256'] === undefined) {
    throw new TypeError('knowledge-maintenance: a passing preflight requires candidateCorpusSha256')
  }
  return {
    formatVersion: 1,
    changeId: maintenanceChangeId(item['changeId'], `${subject}.changeId`),
    round: roundNumber(item['round'], `${subject}.round`),
    proposalSha256: digest(item['proposalSha256'], `${subject}.proposalSha256`),
    validationCasesSha256: digest(item['validationCasesSha256'], `${subject}.validationCasesSha256`),
    baseCorpusSha256: digest(item['baseCorpusSha256'], `${subject}.baseCorpusSha256`),
    ...(item['candidateCorpusSha256'] === undefined
      ? {}
      : { candidateCorpusSha256: digest(item['candidateCorpusSha256'], `${subject}.candidateCorpusSha256`) }),
    passed,
    checks,
  }
}

function parseFinding(value: unknown, index: number): KnowledgeReviewFinding {
  const subject = `review.findings[${index}]`
  const item = record(value, subject)
  exactOptionalFields(
    item,
    ['findingId', 'severity', 'claimIds', 'operationIds', 'validationCaseIds', 'problem'],
    ['requiredChange'],
    subject,
  )
  return {
    findingId: simpleIdentifier(item['findingId'], `${subject}.findingId`),
    severity: enumeration(item['severity'], ['blocking', 'warning', 'note'], `${subject}.severity`),
    claimIds: idArray(item['claimIds'], `${subject}.claimIds`, KnowledgeClaimId),
    operationIds: idArray(item['operationIds'], `${subject}.operationIds`, value => value),
    validationCaseIds: idArray(item['validationCaseIds'], `${subject}.validationCaseIds`, KnowledgeValidationCaseId),
    problem: nonEmptyString(item['problem'], `${subject}.problem`),
    ...(item['requiredChange'] === undefined
      ? {}
      : { requiredChange: nonEmptyString(item['requiredChange'], `${subject}.requiredChange`) }),
  }
}

/** Parse one independent review.json record. */
export function parseKnowledgeReview(text: string): KnowledgeReview {
  const subject = 'review'
  const item = record(parseJson(text, subject), subject)
  exactFields(item, [
    'formatVersion', 'changeId', 'round', 'reviewedAt', 'reviewerIdentity', 'decision',
    'reviewedEvidenceIds', 'findings', 'summary',
  ], subject)
  maintenanceVersion(item, subject)
  const decision = enumeration(item['decision'], ['approved', 'changes_requested', 'rejected'], `${subject}.decision`)
  const findings = array(item['findings'], `${subject}.findings`).map(parseFinding)
  uniqueStrings(findings.map(finding => finding.findingId), 'review finding ids')
  if (decision === 'approved' && findings.some(finding => finding.severity === 'blocking')) {
    throw new TypeError('knowledge-maintenance: an approved review cannot contain blocking findings')
  }
  return {
    formatVersion: 1,
    changeId: maintenanceChangeId(item['changeId'], `${subject}.changeId`),
    round: roundNumber(item['round'], `${subject}.round`),
    reviewedAt: instant(item['reviewedAt'], `${subject}.reviewedAt`),
    reviewerIdentity: nonEmptyString(item['reviewerIdentity'], `${subject}.reviewerIdentity`),
    decision,
    reviewedEvidenceIds: idArray(
      item['reviewedEvidenceIds'],
      `${subject}.reviewedEvidenceIds`,
      KnowledgeEvidenceId,
    ),
    findings,
    summary: nonEmptyString(item['summary'], `${subject}.summary`),
  }
}

/** Parse one decision.json record. */
export function parseKnowledgeDecision(text: string): KnowledgeDecision {
  const subject = 'decision'
  const item = record(parseJson(text, subject), subject)
  exactFields(item, [
    'formatVersion', 'changeId', 'round', 'decision', 'proposalSha256', 'preflightSha256', 'reviewSha256',
    'recordedAt',
  ], subject)
  maintenanceVersion(item, subject)
  return {
    formatVersion: 1,
    changeId: maintenanceChangeId(item['changeId'], `${subject}.changeId`),
    round: roundNumber(item['round'], `${subject}.round`),
    decision: enumeration(item['decision'], ['approved', 'rejected'], `${subject}.decision`),
    proposalSha256: digest(item['proposalSha256'], `${subject}.proposalSha256`),
    preflightSha256: digest(item['preflightSha256'], `${subject}.preflightSha256`),
    reviewSha256: digest(item['reviewSha256'], `${subject}.reviewSha256`),
    recordedAt: instant(item['recordedAt'], `${subject}.recordedAt`),
  }
}

function parseMetrics(value: unknown, subject: string): KnowledgeEvaluationMetrics {
  const item = record(value, subject)
  exactFields(item, ['queryCount', 'recall10', 'mrr10', 'ndcg10', 'success10'], subject)
  return {
    queryCount: count(item['queryCount'], `${subject}.queryCount`),
    recall10: boundedNumber(item['recall10'], 0, 1, `${subject}.recall10`),
    mrr10: boundedNumber(item['mrr10'], 0, 1, `${subject}.mrr10`),
    ndcg10: boundedNumber(item['ndcg10'], 0, 1, `${subject}.ndcg10`),
    success10: boundedNumber(item['success10'], 0, 1, `${subject}.success10`),
  }
}

/** Parse one candidate-validation.json record. */
export function parseKnowledgeCandidateValidation(text: string): KnowledgeCandidateValidation {
  const subject = 'candidate validation'
  const item = record(parseJson(text, subject), subject)
  exactFields(item, [
    'formatVersion', 'changeId', 'round', 'proposalSha256', 'decisionSha256', 'validationCasesSha256',
    'candidateCorpusSha256', 'currentIndexFingerprint', 'candidateIndexFingerprint', 'passed', 'targetFailures',
    'forbiddenFailures', 'temporalFailures', 'criticalRegressionFailures', 'currentMetrics', 'candidateMetrics',
    'buildStatistics', 'comparisonReportPath', 'comparisonReportSha256',
  ], subject)
  maintenanceVersion(item, subject)
  const targetFailures = idArray(item['targetFailures'], `${subject}.targetFailures`, KnowledgeValidationCaseId)
  const forbiddenFailures = idArray(item['forbiddenFailures'], `${subject}.forbiddenFailures`, KnowledgeValidationCaseId)
  const temporalFailures = idArray(item['temporalFailures'], `${subject}.temporalFailures`, KnowledgeValidationCaseId)
  const criticalRegressionFailures = idArray(
    item['criticalRegressionFailures'],
    `${subject}.criticalRegressionFailures`,
    KnowledgeValidationCaseId,
  )
  const passed = boolean(item['passed'], `${subject}.passed`)
  if (passed && [targetFailures, forbiddenFailures, temporalFailures, criticalRegressionFailures]
    .some(failures => failures.length > 0)) {
    throw new TypeError('knowledge-maintenance: a passing candidate validation cannot contain failures')
  }
  return {
    formatVersion: 1,
    changeId: maintenanceChangeId(item['changeId'], `${subject}.changeId`),
    round: roundNumber(item['round'], `${subject}.round`),
    proposalSha256: digest(item['proposalSha256'], `${subject}.proposalSha256`),
    decisionSha256: digest(item['decisionSha256'], `${subject}.decisionSha256`),
    validationCasesSha256: digest(item['validationCasesSha256'], `${subject}.validationCasesSha256`),
    candidateCorpusSha256: digest(item['candidateCorpusSha256'], `${subject}.candidateCorpusSha256`),
    currentIndexFingerprint: digest(item['currentIndexFingerprint'], `${subject}.currentIndexFingerprint`),
    candidateIndexFingerprint: digest(item['candidateIndexFingerprint'], `${subject}.candidateIndexFingerprint`),
    comparisonReportPath: relativePath(item['comparisonReportPath'], `${subject}.comparisonReportPath`),
    comparisonReportSha256: digest(item['comparisonReportSha256'], `${subject}.comparisonReportSha256`),
    passed,
    targetFailures,
    forbiddenFailures,
    temporalFailures,
    criticalRegressionFailures,
    currentMetrics: parseMetrics(item['currentMetrics'], `${subject}.currentMetrics`),
    candidateMetrics: parseMetrics(item['candidateMetrics'], `${subject}.candidateMetrics`),
    buildStatistics: candidateBuildStatistics(item['buildStatistics'], `${subject}.buildStatistics`),
  }
}

/** Parse one application.json record. */
export function parseKnowledgeApplication(text: string): KnowledgeApplication {
  const subject = 'application'
  const item = record(parseJson(text, subject), subject)
  exactFields(item, [
    'formatVersion', 'changeId', 'round', 'appliedAt', 'operatorIdentity', 'previousCorpusSha256',
    'candidateCorpusSha256', 'candidateIndexFingerprint', 'operationCounts',
  ], subject)
  maintenanceVersion(item, subject)
  return {
    formatVersion: 1,
    changeId: maintenanceChangeId(item['changeId'], `${subject}.changeId`),
    round: roundNumber(item['round'], `${subject}.round`),
    appliedAt: instant(item['appliedAt'], `${subject}.appliedAt`),
    operatorIdentity: nonEmptyString(item['operatorIdentity'], `${subject}.operatorIdentity`),
    previousCorpusSha256: digest(item['previousCorpusSha256'], `${subject}.previousCorpusSha256`),
    candidateCorpusSha256: digest(item['candidateCorpusSha256'], `${subject}.candidateCorpusSha256`),
    candidateIndexFingerprint: digest(item['candidateIndexFingerprint'], `${subject}.candidateIndexFingerprint`),
    operationCounts: operationCounts(item['operationCounts'], `${subject}.operationCounts`),
  }
}
