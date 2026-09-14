/** Current/candidate retrieval comparison and immutable validation summary generation. */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type {
  KnowledgeSearchRequest,
} from '@deepseek-ai/dsh-experimental-knowledge'
import { verifyKnowledgeIndex, type KnowledgeIndexManifest } from '../../index-format.ts'
import { calculateQueryMetrics, mean } from '../evaluation/metrics.ts'
import type { EvaluationMetrics } from '../evaluation/types.ts'
import {
  createKnowledgeComparisonProvider,
  runKnowledgeComparisonSide,
  type KnowledgeComparisonProvider,
  type KnowledgeComparisonSide,
} from './comparison-provider.ts'
import { parseGenericKnowledgeCorpus } from './materialize.ts'
import {
  maintenanceSha256,
  renderMaintenanceJson,
  type GenericKnowledgeDocument,
  type KnowledgeCandidateBuildStatistics,
  type KnowledgeCandidateValidation,
  type KnowledgeChangeId,
  type KnowledgeEvaluationMetrics,
  type KnowledgeValidationCase,
  type VersionedMaintenanceRecord,
} from './records.ts'

/** One validation case and both retrieval outcomes. */
interface KnowledgeComparisonCaseResult {
  readonly caseId: KnowledgeValidationCase['caseId']
  readonly category: KnowledgeValidationCase['category']
  readonly request: KnowledgeSearchRequest
  readonly current: KnowledgeComparisonSide
  readonly candidate: KnowledgeComparisonSide
  readonly candidateFailures: readonly string[]
}

/** Detailed ignored-cache report for one Current/Candidate comparison. */
interface KnowledgeComparisonReport extends VersionedMaintenanceRecord {
  readonly changeId: KnowledgeChangeId
  readonly round: number
  readonly createdAt: string
  readonly currentIndexFingerprint: string
  readonly candidateIndexFingerprint: string
  readonly cases: readonly KnowledgeComparisonCaseResult[]
}

/** Immutable inputs for one Current/Candidate comparison. */
export interface KnowledgeComparisonInput {
  readonly changeId: KnowledgeChangeId
  readonly round: number
  readonly proposalSha256: string
  readonly decisionSha256: string
  readonly validationCasesSha256: string
  readonly candidateCorpusPath: string
  readonly candidateCorpusSha256: string
  readonly currentIndexDir: string
  readonly currentIndexFingerprint: string
  readonly candidateIndexDir: string
  readonly candidateIndexFingerprint: string
  readonly modelCacheDir?: string
  readonly cases: readonly KnowledgeValidationCase[]
  readonly targetMaxRank: number
  readonly maxRecall10Regression: number
  readonly maxNdcg10Regression: number
  readonly buildStatistics: KnowledgeCandidateBuildStatistics
  readonly comparisonReportPath: string
  readonly comparisonReportRelativePath: string
}

function metadataFailures(
  documents: NonNullable<KnowledgeComparisonSide['documents']>,
  corpus: ReadonlyMap<string, GenericKnowledgeDocument>,
): string[] {
  const failures: string[] = []
  for (const result of documents) {
    const source = corpus.get(result.documentId)
    if (source === undefined) {
      failures.push(`candidate returned document ${result.documentId} absent from the candidate corpus`)
      continue
    }
    const pairs = [
      ['title', result.title, source.title],
      ['source', result.source, source.source],
      ['sourceVersion', result.sourceVersion, source.sourceVersion],
      ['validFrom', result.validFrom, source.validFrom],
      ['validUntil', result.validUntil, source.validUntil],
      ['supersedes', result.supersedes, source.supersedes],
    ] as const
    for (const [field, actual, expected] of pairs) {
      if (actual !== expected) failures.push(`candidate metadata ${result.documentId}.${field} does not match the corpus`)
    }
  }
  return failures
}

function assertionFailures(
  validationCase: KnowledgeValidationCase,
  side: KnowledgeComparisonSide,
  corpus: ReadonlyMap<string, GenericKnowledgeDocument>,
  targetMaxRank: number,
): string[] {
  if (side.error !== undefined) return [`candidate provider failed: ${side.error}`]
  const documents = side.documents as NonNullable<KnowledgeComparisonSide['documents']>
  const ranks = new Map(documents.map(document => [document.documentId as string, document.bestRank]))
  const rankLimit = validationCase.maxRequiredRank
    ?? (validationCase.category === 'regression' ? undefined : targetMaxRank)
  const failures = rankLimit === undefined
    ? []
    : (validationCase.requiredDocumentIds ?? []).flatMap((id) => {
      const rank = ranks.get(id)
      return rank === undefined || rank > rankLimit
        ? [`required document ${id} was not ranked within ${rankLimit}`]
        : []
    })
  for (const id of validationCase.forbiddenDocumentIds ?? []) {
    if (ranks.has(id)) failures.push(`forbidden document ${id} was returned`)
  }
  failures.push(...metadataFailures(documents, corpus))
  return failures
}

function metrics(
  cases: readonly KnowledgeValidationCase[],
  results: readonly KnowledgeComparisonCaseResult[],
  side: 'current' | 'candidate',
): KnowledgeEvaluationMetrics {
  const selected = cases.filter(validationCase => validationCase.category === 'regression')
  if (selected.length === 0) return { queryCount: 0, recall10: 0, mrr10: 0, ndcg10: 0, success10: 0 }
  const byId = new Map(results.map(result => [result.caseId, result]))
  const perQuery: EvaluationMetrics[] = selected.map((validationCase) => {
    const outcome = byId.get(validationCase.caseId)?.[side]
    /* v8 ignore next 3 -- every input case produces one result and provider failures are rejected before metrics run. */
    if (outcome?.error !== undefined || outcome?.documents === undefined) {
      throw new TypeError(`knowledge-maintenance: ${side} provider failed regression case ${validationCase.caseId}`)
    }
    const relevant = validationCase.requiredDocumentIds ?? []
    if (relevant.length === 0) {
      throw new TypeError(`knowledge-maintenance: regression case ${validationCase.caseId} requires requiredDocumentIds`)
    }
    return calculateQueryMetrics({
      id: validationCase.caseId,
      text: validationCase.query,
      relevantDocuments: relevant.map(documentId => ({ documentId, relevance: 1 })),
    }, outcome.documents.map(document => document.documentId))
  })
  return {
    queryCount: perQuery.length,
    recall10: mean(perQuery.map(value => value.recallAt10)),
    mrr10: mean(perQuery.map(value => value.mrrAt10)),
    ndcg10: mean(perQuery.map(value => value.ndcgAt10)),
    success10: mean(perQuery.map(value => value.successAt10)),
  }
}

async function writeReport(path: string, report: KnowledgeComparisonReport): Promise<string> {
  await mkdir(dirname(path), { recursive: true })
  const text = renderMaintenanceJson(report)
  const temporaryPath = `${path}.${process.pid}.tmp`
  await writeFile(temporaryPath, text)
  await rename(temporaryPath, path)
  return maintenanceSha256(text)
}

function sameRetrievalConfiguration(current: KnowledgeIndexManifest, candidate: KnowledgeIndexManifest): boolean {
  const denseConfig = (manifest: KnowledgeIndexManifest) => manifest.dense === undefined
    ? undefined
    : {
      modelId: manifest.dense.modelId,
      revision: manifest.dense.revision,
      dtype: manifest.dense.dtype,
      modelFile: manifest.dense.modelFile,
      pooling: manifest.dense.pooling,
      normalized: manifest.dense.normalized,
      dimensions: manifest.dense.dimensions,
      maxTokens: manifest.dense.maxTokens,
      queryPrefix: manifest.dense.queryPrefix,
      exactScanMaxElements: manifest.dense.exactScanMaxElements,
      resolvedIndex: manifest.dense.resolvedIndex,
      autoDenseIndex: manifest.dense.autoDenseIndex,
    }
  return JSON.stringify({ chunking: current.chunking, bm25: current.bm25, dense: denseConfig(current), hnsw: current.hnsw })
    === JSON.stringify({ chunking: candidate.chunking, bm25: candidate.bm25, dense: denseConfig(candidate), hnsw: candidate.hnsw })
}

/** Run identical retrieval cases against current and candidate indexes and persist their detailed report. */
export async function compareKnowledgeCandidate(input: KnowledgeComparisonInput): Promise<KnowledgeCandidateValidation> {
  if (input.cases.length === 0) throw new TypeError('knowledge-maintenance: comparison requires at least one validation case')
  const duplicate = input.cases.find((item, index) => input.cases.findIndex(entry => entry.caseId === item.caseId) !== index)
  if (duplicate !== undefined) throw new TypeError(`knowledge-maintenance: duplicate validation case ${duplicate.caseId}`)
  const agentCase = input.cases.find(validationCase => validationCase.category === 'agent')
  if (agentCase !== undefined) {
    throw new TypeError(`knowledge-maintenance: agent case ${agentCase.caseId} requires the maintenance Skill scenario runner`)
  }
  if (input.cases.some(validationCase => validationCase.strategy?.rerank === 'on')) {
    throw new TypeError('knowledge-maintenance: explicit reranking requires a separately frozen reranker configuration')
  }
  const [currentManifest, candidateManifest, candidateCorpusText, currentFingerprint, candidateFingerprint] = await Promise.all([
    verifyKnowledgeIndex(input.currentIndexDir),
    verifyKnowledgeIndex(input.candidateIndexDir),
    readFile(input.candidateCorpusPath, 'utf8'),
    readFile(join(input.currentIndexDir, 'manifest.json')).then(maintenanceSha256),
    readFile(join(input.candidateIndexDir, 'manifest.json')).then(maintenanceSha256),
  ])
  if (currentFingerprint !== input.currentIndexFingerprint) {
    throw new TypeError('knowledge-maintenance: current index fingerprint changed before comparison')
  }
  if (candidateFingerprint !== input.candidateIndexFingerprint) {
    throw new TypeError('knowledge-maintenance: candidate index fingerprint changed before comparison')
  }
  if (maintenanceSha256(candidateCorpusText) !== input.candidateCorpusSha256) {
    throw new TypeError('knowledge-maintenance: candidate corpus digest changed before comparison')
  }
  if (!sameRetrievalConfiguration(currentManifest, candidateManifest)) {
    throw new TypeError('knowledge-maintenance: candidate retrieval configuration differs from the current index')
  }
  const maxResults = Math.max(...input.cases.map(validationCase => validationCase.maxResults))
  const current = await createKnowledgeComparisonProvider(input.currentIndexDir, currentManifest, maxResults, input.modelCacheDir)
  let candidate: KnowledgeComparisonProvider
  try {
    candidate = await createKnowledgeComparisonProvider(input.candidateIndexDir, candidateManifest, maxResults, input.modelCacheDir)
  } catch (error) {
    await current.dispose()
    throw error
  }
  const corpus = new Map(parseGenericKnowledgeCorpus(candidateCorpusText, input.candidateCorpusPath)
    .map(document => [document.id as string, document]))
  const results: KnowledgeComparisonCaseResult[] = []
  try {
    for (const validationCase of input.cases) {
      const request: KnowledgeSearchRequest = {
        query: validationCase.query,
        maxResults: validationCase.maxResults,
        asOf: validationCase.asOf ?? new Date().toISOString(),
        ...(validationCase.strategy === undefined ? {} : { strategy: validationCase.strategy }),
      }
      const [currentSide, candidateSide] = await Promise.all([
        runKnowledgeComparisonSide(current, request),
        runKnowledgeComparisonSide(candidate, request),
      ])
      results.push({
        caseId: validationCase.caseId,
        category: validationCase.category,
        request,
        current: currentSide,
        candidate: candidateSide,
        candidateFailures: assertionFailures(validationCase, candidateSide, corpus, input.targetMaxRank),
      })
    }
  } finally {
    await Promise.allSettled([current.dispose(), candidate.dispose()])
  }
  const report: KnowledgeComparisonReport = {
    formatVersion: 1,
    changeId: input.changeId,
    round: input.round,
    createdAt: new Date().toISOString(),
    currentIndexFingerprint: input.currentIndexFingerprint,
    candidateIndexFingerprint: input.candidateIndexFingerprint,
    cases: results,
  }
  const comparisonReportSha256 = await writeReport(input.comparisonReportPath, report)
  const failedProviderCase = results.find(result => result.current.error !== undefined || result.candidate.error !== undefined)
  if (failedProviderCase !== undefined) {
    throw new TypeError(`knowledge-maintenance: provider failed comparison case ${failedProviderCase.caseId}; see ${input.comparisonReportPath}`)
  }
  const currentMetrics = metrics(input.cases, results, 'current')
  const candidateMetrics = metrics(input.cases, results, 'candidate')
  const failedCases = new Map(results.filter(result => result.candidateFailures.length > 0)
    .map(result => [result.caseId, result.category]))
  const regressionCases = input.cases.filter(validationCase => validationCase.category === 'regression')
  const recallRegression = currentMetrics.recall10 - candidateMetrics.recall10 > input.maxRecall10Regression
  const ndcgRegression = currentMetrics.ndcg10 - candidateMetrics.ndcg10 > input.maxNdcg10Regression
  const criticalRegressionFailures = regressionCases
    .filter(validationCase => failedCases.has(validationCase.caseId) || recallRegression || ndcgRegression)
    .map(validationCase => validationCase.caseId)
  const targetFailures = input.cases.filter(validationCase => validationCase.category === 'target'
    && failedCases.has(validationCase.caseId)).map(validationCase => validationCase.caseId)
  const forbiddenFailures = input.cases.filter(validationCase => validationCase.category === 'forbidden'
    && failedCases.has(validationCase.caseId)).map(validationCase => validationCase.caseId)
  const temporalFailures = input.cases.filter(validationCase => validationCase.category === 'temporal'
    && failedCases.has(validationCase.caseId)).map(validationCase => validationCase.caseId)
  const passed = targetFailures.length === 0
    && forbiddenFailures.length === 0
    && temporalFailures.length === 0
    && criticalRegressionFailures.length === 0
    && !(input.buildStatistics.recomputedDocumentCount === 0 && input.buildStatistics.encodedInputCount > 0)
  return {
    formatVersion: 1,
    changeId: input.changeId,
    round: input.round,
    proposalSha256: input.proposalSha256,
    decisionSha256: input.decisionSha256,
    validationCasesSha256: input.validationCasesSha256,
    candidateCorpusSha256: input.candidateCorpusSha256,
    currentIndexFingerprint: input.currentIndexFingerprint,
    candidateIndexFingerprint: input.candidateIndexFingerprint,
    comparisonReportPath: input.comparisonReportRelativePath,
    comparisonReportSha256,
    passed,
    targetFailures,
    forbiddenFailures,
    temporalFailures,
    criticalRegressionFailures,
    currentMetrics,
    candidateMetrics,
    buildStatistics: input.buildStatistics,
  }
}
