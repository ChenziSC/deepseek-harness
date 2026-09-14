/** Strict parsers for maintenance configuration, requests, evidence, proposals, and cases. */

import { isAbsolute, normalize, sep } from 'node:path'
import {
  KnowledgeDocumentId,
  type KnowledgeSearchStrategy,
} from '@deepseek-ai/dsh-experimental-knowledge'
import { parseCorpusDocumentLine } from '../../corpus.ts'
import { genericKnowledgeDocument } from './generic-document.ts'
import {
  array,
  boundedNumber,
  count,
  digest,
  enumeration,
  exactFields,
  exactOptionalFields,
  instant,
  maintenanceChangeId,
  maintenanceVersion,
  nonEmptyString,
  parseJson,
  record,
  roundNumber,
  simpleIdentifier,
  textString,
  uniqueStrings,
} from './record-values.ts'
import {
  KnowledgeClaimId,
  KnowledgeEvidenceId,
  KnowledgeValidationCaseId,
  type GenericKnowledgeDocument,
  type KnowledgeChangeOperation,
  type KnowledgeChangeRequest,
  type KnowledgeClaim,
  type KnowledgeEvidenceRef,
  type KnowledgeMaintenanceConfig,
  type KnowledgeProposal,
  type KnowledgeValidationCase,
} from './records.ts'

function relativePath(value: unknown, subject: string): string {
  const path = nonEmptyString(value, subject)
  const normalized = normalize(path)
  if (isAbsolute(path) || normalized === '..' || normalized.startsWith(`..${sep}`)) {
    throw new TypeError(`knowledge-maintenance: ${subject} must stay within the knowledge workspace`)
  }
  return path
}

function stringArray(value: unknown, subject: string, allowEmpty = true): readonly string[] {
  const values = array(value, subject).map((entry, index) => nonEmptyString(entry, `${subject}[${index}]`))
  if (!allowEmpty && values.length === 0) throw new TypeError(`knowledge-maintenance: ${subject} must not be empty`)
  return uniqueStrings(values, subject)
}

function parseDocument(value: unknown, subject: string): GenericKnowledgeDocument {
  const item = record(value, subject)
  return genericKnowledgeDocument(parseCorpusDocumentLine(JSON.stringify(item), 'generic', subject, 1))
}

function parseStrategy(value: unknown, subject: string): KnowledgeSearchStrategy {
  const item = record(value, subject)
  exactOptionalFields(item, [], ['retrieval', 'denseIndex', 'rerank'], subject)
  return {
    ...(item['retrieval'] === undefined
      ? {}
      : { retrieval: enumeration(item['retrieval'], ['auto', 'bm25', 'dense', 'hybrid'], `${subject}.retrieval`) }),
    ...(item['denseIndex'] === undefined
      ? {}
      : { denseIndex: enumeration(item['denseIndex'], ['auto', 'exact', 'hnsw'], `${subject}.denseIndex`) }),
    ...(item['rerank'] === undefined
      ? {}
      : { rerank: enumeration(item['rerank'], ['auto', 'on', 'off'], `${subject}.rerank`) }),
  }
}

/** Parse one maintenance.json file and apply the version-one defaults. */
export function parseKnowledgeMaintenanceConfig(text: string): KnowledgeMaintenanceConfig {
  const subject = 'maintenance config'
  const item = record(parseJson(text, subject), subject)
  exactOptionalFields(
    item,
    ['formatVersion', 'corpusPath', 'currentIndexDir', 'cacheRoot', 'coreValidationCasesPath'],
    [
      'modelCacheDir', 'derivedCacheDir', 'vectorCacheDir', 'maxReviewRounds', 'targetMaxRank',
      'maxRecall10Regression', 'maxNdcg10Regression', 'embeddingBatchSize',
    ],
    subject,
  )
  maintenanceVersion(item, subject)
  const maxReviewRounds = item['maxReviewRounds'] === undefined ? 3 : count(item['maxReviewRounds'], `${subject}.maxReviewRounds`)
  const targetMaxRank = item['targetMaxRank'] === undefined ? 5 : count(item['targetMaxRank'], `${subject}.targetMaxRank`)
  const embeddingBatchSize = item['embeddingBatchSize'] === undefined
    ? 32
    : count(item['embeddingBatchSize'], `${subject}.embeddingBatchSize`)
  if (maxReviewRounds < 1 || maxReviewRounds > 5) {
    throw new TypeError('knowledge-maintenance: maintenance config.maxReviewRounds must be from 1 through 5')
  }
  if (targetMaxRank < 1 || targetMaxRank > 20) {
    throw new TypeError('knowledge-maintenance: maintenance config.targetMaxRank must be from 1 through 20')
  }
  if (embeddingBatchSize < 1) {
    throw new TypeError('knowledge-maintenance: maintenance config.embeddingBatchSize must be positive')
  }
  return {
    formatVersion: 1,
    corpusPath: relativePath(item['corpusPath'], `${subject}.corpusPath`),
    currentIndexDir: relativePath(item['currentIndexDir'], `${subject}.currentIndexDir`),
    cacheRoot: relativePath(item['cacheRoot'], `${subject}.cacheRoot`),
    ...(item['modelCacheDir'] === undefined ? {} : { modelCacheDir: relativePath(item['modelCacheDir'], `${subject}.modelCacheDir`) }),
    ...(item['derivedCacheDir'] === undefined ? {} : { derivedCacheDir: relativePath(item['derivedCacheDir'], `${subject}.derivedCacheDir`) }),
    ...(item['vectorCacheDir'] === undefined ? {} : { vectorCacheDir: relativePath(item['vectorCacheDir'], `${subject}.vectorCacheDir`) }),
    coreValidationCasesPath: relativePath(item['coreValidationCasesPath'], `${subject}.coreValidationCasesPath`),
    embeddingBatchSize,
    maxReviewRounds,
    targetMaxRank,
    maxRecall10Regression: item['maxRecall10Regression'] === undefined
      ? 0.01
      : boundedNumber(item['maxRecall10Regression'], 0, 1, `${subject}.maxRecall10Regression`),
    maxNdcg10Regression: item['maxNdcg10Regression'] === undefined
      ? 0.01
      : boundedNumber(item['maxNdcg10Regression'], 0, 1, `${subject}.maxNdcg10Regression`),
  }
}

/** Parse one immutable request.json record. */
export function parseKnowledgeChangeRequest(text: string): KnowledgeChangeRequest {
  const subject = 'change request'
  const item = record(parseJson(text, subject), subject)
  exactFields(item, [
    'formatVersion', 'changeId', 'createdAt', 'summary', 'intent', 'repositoryRevision', 'corpusPath',
    'baseCorpusSha256', 'currentIndexFingerprint', 'requestedBy',
  ], subject)
  maintenanceVersion(item, subject)
  const revision = nonEmptyString(item['repositoryRevision'], `${subject}.repositoryRevision`)
  if (!/^[a-f0-9]{40}$/u.test(revision)) {
    throw new TypeError('knowledge-maintenance: change request.repositoryRevision must be a full lowercase commit SHA')
  }
  return {
    formatVersion: 1,
    changeId: maintenanceChangeId(item['changeId'], `${subject}.changeId`),
    createdAt: instant(item['createdAt'], `${subject}.createdAt`),
    summary: nonEmptyString(item['summary'], `${subject}.summary`),
    intent: nonEmptyString(item['intent'], `${subject}.intent`),
    repositoryRevision: revision,
    corpusPath: relativePath(item['corpusPath'], `${subject}.corpusPath`),
    baseCorpusSha256: digest(item['baseCorpusSha256'], `${subject}.baseCorpusSha256`),
    currentIndexFingerprint: digest(item['currentIndexFingerprint'], `${subject}.currentIndexFingerprint`),
    requestedBy: nonEmptyString(item['requestedBy'], `${subject}.requestedBy`),
  }
}

function parseJsonl<T>(text: string, subject: string, parse: (value: unknown, line: number) => T): T[] {
  const output: T[] = []
  for (const [index, line] of text.split('\n').entries()) {
    if (line.trim().length === 0) continue
    output.push(parse(parseJson(line, `${subject}:${index + 1}`), index + 1))
  }
  return output
}

/** Parse append-only evidence.jsonl records and reject duplicate evidence ids. */
export function parseKnowledgeEvidenceJsonl(text: string): KnowledgeEvidenceRef[] {
  const evidence = parseJsonl(text, 'evidence', (value, line) => {
    const subject = `evidence:${line}`
    const item = record(value, subject)
    exactOptionalFields(
      item,
      ['formatVersion', 'evidenceId', 'kind', 'locator', 'sha256', 'capturedAt', 'description'],
      ['revision', 'excerpt'],
      subject,
    )
    maintenanceVersion(item, subject)
    const kind = enumeration(
      item['kind'],
      ['repository-file', 'external-artifact', 'conversation', 'tool-result'],
      `${subject}.kind`,
    )
    const locator = kind === 'repository-file'
      ? relativePath(item['locator'], `${subject}.locator`)
      : nonEmptyString(item['locator'], `${subject}.locator`)
    const revision = item['revision'] === undefined
      ? undefined
      : nonEmptyString(item['revision'], `${subject}.revision`)
    if (kind === 'repository-file' && (revision === undefined || !/^[a-f0-9]{40}$/u.test(revision))) {
      throw new TypeError(`knowledge-maintenance: ${subject}.revision must be a full lowercase commit SHA for repository-file evidence`)
    }
    return {
      formatVersion: 1 as const,
      evidenceId: KnowledgeEvidenceId(simpleIdentifier(item['evidenceId'], `${subject}.evidenceId`)),
      kind,
      locator,
      ...(revision === undefined ? {} : { revision }),
      sha256: digest(item['sha256'], `${subject}.sha256`),
      capturedAt: instant(item['capturedAt'], `${subject}.capturedAt`),
      description: nonEmptyString(item['description'], `${subject}.description`),
      ...(item['excerpt'] === undefined ? {} : { excerpt: textString(item['excerpt'], `${subject}.excerpt`) }),
    }
  })
  uniqueStrings(evidence.map(item => item.evidenceId), 'evidence ids')
  return evidence
}

function parseOperation(value: unknown, index: number): KnowledgeChangeOperation {
  const subject = `proposal.operations[${index}]`
  const item = record(value, subject)
  const kind = enumeration(item['kind'], ['add', 'replace', 'remove'], `${subject}.kind`)
  const claimIds = stringArray(item['claimIds'], `${subject}.claimIds`, false).map(KnowledgeClaimId)
  const operationId = simpleIdentifier(item['operationId'], `${subject}.operationId`)
  if (kind === 'add') {
    exactFields(item, ['kind', 'operationId', 'document', 'claimIds'], subject)
    return { kind, operationId, document: parseDocument(item['document'], `${subject}.document`), claimIds }
  }
  if (kind === 'remove') {
    exactFields(item, ['kind', 'operationId', 'documentId', 'expectedDocumentSha256', 'claimIds'], subject)
    return {
      kind,
      operationId,
      documentId: KnowledgeDocumentId(nonEmptyString(item['documentId'], `${subject}.documentId`)),
      expectedDocumentSha256: digest(item['expectedDocumentSha256'], `${subject}.expectedDocumentSha256`),
      claimIds,
    }
  }
  exactFields(item, ['kind', 'operationId', 'documentId', 'expectedDocumentSha256', 'document', 'claimIds'], subject)
  const documentId = KnowledgeDocumentId(nonEmptyString(item['documentId'], `${subject}.documentId`))
  const document = parseDocument(item['document'], `${subject}.document`)
  if (document.id !== documentId) {
    throw new TypeError(`knowledge-maintenance: ${subject}.document.id must equal documentId`)
  }
  return {
    kind,
    operationId,
    documentId,
    expectedDocumentSha256: digest(item['expectedDocumentSha256'], `${subject}.expectedDocumentSha256`),
    document,
    claimIds,
  }
}

function parseClaim(value: unknown, index: number): KnowledgeClaim {
  const subject = `proposal.claims[${index}]`
  const item = record(value, subject)
  exactOptionalFields(item, ['claimId', 'statement', 'operationIds', 'evidenceIds'], ['qualification'], subject)
  return {
    claimId: KnowledgeClaimId(simpleIdentifier(item['claimId'], `${subject}.claimId`)),
    statement: nonEmptyString(item['statement'], `${subject}.statement`),
    operationIds: stringArray(item['operationIds'], `${subject}.operationIds`, false),
    evidenceIds: stringArray(item['evidenceIds'], `${subject}.evidenceIds`, false).map(KnowledgeEvidenceId),
    ...(item['qualification'] === undefined
      ? {}
      : { qualification: nonEmptyString(item['qualification'], `${subject}.qualification`) }),
  }
}

/** Parse one proposal.json record and its local uniqueness rules. */
export function parseKnowledgeProposal(text: string): KnowledgeProposal {
  const subject = 'proposal'
  const item = record(parseJson(text, subject), subject)
  exactFields(item, [
    'formatVersion', 'changeId', 'round', 'createdAt', 'baseCorpusSha256', 'summary', 'operations', 'claims',
    'proposerReport',
  ], subject)
  maintenanceVersion(item, subject)
  const operations = array(item['operations'], `${subject}.operations`).map(parseOperation)
  const claims = array(item['claims'], `${subject}.claims`).map(parseClaim)
  uniqueStrings(operations.map(operation => operation.operationId), 'proposal operation ids')
  uniqueStrings(claims.map(claim => claim.claimId), 'proposal claim ids')
  const documentIds = operations.map(operation => operation.kind === 'add' ? operation.document.id : operation.documentId)
  uniqueStrings(documentIds, 'proposal operation document ids')
  const proposerReport = record(item['proposerReport'], `${subject}.proposerReport`)
  exactFields(
    proposerReport,
    ['searchedQueries', 'inspectedDocumentIds', 'unresolvedQuestions'],
    `${subject}.proposerReport`,
  )
  return {
    formatVersion: 1,
    changeId: maintenanceChangeId(item['changeId'], `${subject}.changeId`),
    round: roundNumber(item['round'], `${subject}.round`),
    createdAt: instant(item['createdAt'], `${subject}.createdAt`),
    baseCorpusSha256: digest(item['baseCorpusSha256'], `${subject}.baseCorpusSha256`),
    summary: nonEmptyString(item['summary'], `${subject}.summary`),
    operations,
    claims,
    proposerReport: {
      searchedQueries: stringArray(proposerReport['searchedQueries'], `${subject}.proposerReport.searchedQueries`),
      inspectedDocumentIds: stringArray(
        proposerReport['inspectedDocumentIds'],
        `${subject}.proposerReport.inspectedDocumentIds`,
      ).map(KnowledgeDocumentId),
      unresolvedQuestions: stringArray(
        proposerReport['unresolvedQuestions'],
        `${subject}.proposerReport.unresolvedQuestions`,
      ),
    },
  }
}

/** Parse validation-cases.jsonl and reject duplicate case ids. */
export function parseKnowledgeValidationCasesJsonl(text: string): KnowledgeValidationCase[] {
  const cases = parseJsonl(text, 'validation cases', (value, line) => {
    const subject = `validation cases:${line}`
    const item = record(value, subject)
    exactOptionalFields(
      item,
      ['formatVersion', 'caseId', 'category', 'query', 'maxResults'],
      ['asOf', 'strategy', 'requiredDocumentIds', 'forbiddenDocumentIds', 'maxRequiredRank', 'expectedClaims'],
      subject,
    )
    maintenanceVersion(item, subject)
    const maxResults = count(item['maxResults'], `${subject}.maxResults`)
    if (maxResults < 1) throw new TypeError(`knowledge-maintenance: ${subject}.maxResults must be positive`)
    const maxRequiredRank = item['maxRequiredRank'] === undefined
      ? undefined
      : count(item['maxRequiredRank'], `${subject}.maxRequiredRank`)
    if (maxRequiredRank !== undefined && (maxRequiredRank < 1 || maxRequiredRank > maxResults)) {
      throw new TypeError(`knowledge-maintenance: ${subject}.maxRequiredRank must be from 1 through maxResults`)
    }
    return {
      formatVersion: 1 as const,
      caseId: KnowledgeValidationCaseId(simpleIdentifier(item['caseId'], `${subject}.caseId`)),
      category: enumeration(item['category'], ['target', 'forbidden', 'temporal', 'regression', 'agent'], `${subject}.category`),
      query: nonEmptyString(item['query'], `${subject}.query`),
      ...(item['asOf'] === undefined ? {} : { asOf: instant(item['asOf'], `${subject}.asOf`) }),
      ...(item['strategy'] === undefined ? {} : { strategy: parseStrategy(item['strategy'], `${subject}.strategy`) }),
      maxResults,
      ...(item['requiredDocumentIds'] === undefined
        ? {}
        : { requiredDocumentIds: stringArray(item['requiredDocumentIds'], `${subject}.requiredDocumentIds`, false).map(KnowledgeDocumentId) }),
      ...(item['forbiddenDocumentIds'] === undefined
        ? {}
        : { forbiddenDocumentIds: stringArray(item['forbiddenDocumentIds'], `${subject}.forbiddenDocumentIds`, false).map(KnowledgeDocumentId) }),
      ...(maxRequiredRank === undefined ? {} : { maxRequiredRank }),
      ...(item['expectedClaims'] === undefined
        ? {}
        : { expectedClaims: stringArray(item['expectedClaims'], `${subject}.expectedClaims`, false) }),
    }
  })
  uniqueStrings(cases.map(item => item.caseId), 'validation case ids')
  return cases
}
