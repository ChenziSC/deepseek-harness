/** Deterministic Generic JSONL hashing, mutation, diffing, and candidate publication. */

import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { compareCodePoints } from '../../ordering.ts'
import { parseCorpusDocumentLine } from '../../corpus.ts'
import { lengthEncodedSha256 } from '../../storage/cache-primitives.ts'
import { genericKnowledgeDocument } from './generic-document.ts'
import {
  count,
  digest,
  exactFields,
  maintenanceChangeId,
  maintenanceVersion,
  operationCounts,
  parseJson,
  record,
  roundNumber,
} from './record-values.ts'
import {
  maintenanceSha256,
  renderMaintenanceJson,
  type GenericKnowledgeDocument,
  type KnowledgeChangeOperation,
  type KnowledgeChangeRequest,
  type KnowledgeProposal,
  type VersionedMaintenanceRecord,
} from './records.ts'

/** Summary of one deterministic candidate-corpus materialization. */
export interface KnowledgeMaterialization {
  readonly corpusText: string
  readonly diffText: string
  readonly baseCorpusSha256: string
  readonly candidateCorpusSha256: string
  readonly documentSha256: Readonly<Record<string, string>>
  readonly documentCount: number
  readonly operationCounts: {
    readonly added: number
    readonly replaced: number
    readonly removed: number
  }
}

/** Small ignored-cache manifest written beside a materialized candidate. */
export interface KnowledgeMaterializationManifest extends VersionedMaintenanceRecord {
  readonly changeId: string
  readonly round: number
  readonly proposalSha256: string
  readonly baseCorpusSha256: string
  readonly candidateCorpusSha256: string
  readonly sourceDiffSha256: string
  readonly documentSha256: Readonly<Record<string, string>>
  readonly documentCount: number
  readonly operationCounts: KnowledgeMaterialization['operationCounts']
}

function optionalIdentity(value: string | undefined): string {
  return value === undefined ? 'absent' : `present:${value}`
}

/** Compute the canonical semantic digest of one Generic JSONL document. */
export function genericDocumentSha256(document: GenericKnowledgeDocument): string {
  return lengthEncodedSha256([
    document.id,
    optionalIdentity(document.title),
    document.text,
    optionalIdentity(document.source),
    optionalIdentity(document.sourceVersion),
    optionalIdentity(document.validFrom),
    optionalIdentity(document.validUntil),
    optionalIdentity(document.supersedes),
  ])
}

/** Render one Generic JSONL document in the fixed field order. */
export function renderGenericKnowledgeDocument(document: GenericKnowledgeDocument): string {
  const fields: Array<readonly [string, string | undefined]> = [
    ['id', document.id],
    ['title', document.title],
    ['text', document.text],
    ['source', document.source],
    ['sourceVersion', document.sourceVersion],
    ['validFrom', document.validFrom],
    ['validUntil', document.validUntil],
    ['supersedes', document.supersedes],
  ]
  return JSON.stringify(Object.fromEntries(fields.filter((entry): entry is readonly [string, string] => {
    return entry[1] !== undefined
  })))
}

/** Parse a Generic JSONL corpus while preserving source order. */
export function parseGenericKnowledgeCorpus(text: string, source: string): GenericKnowledgeDocument[] {
  const documents: GenericKnowledgeDocument[] = []
  const ids = new Set<string>()
  for (const [index, input] of text.split('\n').entries()) {
    const line = input.replace(/\r$/u, '')
    if (line.trim().length === 0) continue
    const parsed = parseCorpusDocumentLine(line, 'generic', source, index + 1)
    if (ids.has(parsed.id)) throw new TypeError(`knowledge-maintenance: ${source}:${index + 1}: duplicate document id ${JSON.stringify(parsed.id)}`)
    ids.add(parsed.id)
    documents.push(genericKnowledgeDocument(parsed))
  }
  return documents
}

function operationDocumentId(operation: KnowledgeChangeOperation): string {
  return operation.kind === 'add' ? operation.document.id : operation.documentId
}

function renderSourceDiff(
  corpusPath: string,
  baseline: readonly GenericKnowledgeDocument[],
  candidate: readonly GenericKnowledgeDocument[],
  operations: readonly KnowledgeChangeOperation[],
): string {
  if (operations.length === 0) return ''
  const oldPositions = new Map(baseline.map((document, index) => [document.id as string, index + 1]))
  const newPositions = new Map(candidate.map((document, index) => [document.id as string, index + 1]))
  const candidateIds = new Set(candidate.map(document => document.id as string))
  const oldDocuments = new Map(baseline.map(document => [document.id as string, document]))
  const lines = [`--- a/${corpusPath}`, `+++ b/${corpusPath}`]
  for (const operation of operations) {
    const id = operationDocumentId(operation)
    if (operation.kind === 'add') {
      lines.push(`@@ -${baseline.length},0 +${newPositions.get(id) as number},1 @@`)
      lines.push(`+${renderGenericKnowledgeDocument(operation.document)}`)
      continue
    }
    const oldLine = oldPositions.get(id) as number
    if (operation.kind === 'remove') {
      const newLine = baseline.slice(0, oldLine - 1).filter(document => candidateIds.has(document.id)).length + 1
      lines.push(`@@ -${oldLine},1 +${newLine},0 @@`)
      lines.push(`-${renderGenericKnowledgeDocument(oldDocuments.get(id) as GenericKnowledgeDocument)}`)
      continue
    }
    lines.push(`@@ -${oldLine},1 +${newPositions.get(id) as number},1 @@`)
    lines.push(`-${renderGenericKnowledgeDocument(oldDocuments.get(id) as GenericKnowledgeDocument)}`)
    lines.push(`+${renderGenericKnowledgeDocument(operation.document)}`)
  }
  return `${lines.join('\n')}\n`
}

/** Apply one proposal to a baseline in memory without modifying the source corpus. */
export function materializeKnowledgeCorpus(
  baseCorpusText: string,
  request: KnowledgeChangeRequest,
  proposal: KnowledgeProposal,
): KnowledgeMaterialization {
  const baseCorpusSha256 = maintenanceSha256(baseCorpusText)
  if (request.changeId !== proposal.changeId) {
    throw new TypeError('knowledge-maintenance: proposal changeId does not match request')
  }
  if (baseCorpusSha256 !== request.baseCorpusSha256 || proposal.baseCorpusSha256 !== request.baseCorpusSha256) {
    throw new TypeError(`knowledge-maintenance: ${request.changeId} baseline corpus digest has changed`)
  }
  const baseline = parseGenericKnowledgeCorpus(baseCorpusText, request.corpusPath)
  const byId = new Map(baseline.map(document => [document.id as string, document]))
  const sortedOperations = [...proposal.operations].sort((left, right) => {
    const byDocument = compareCodePoints(operationDocumentId(left), operationDocumentId(right))
    return byDocument === 0 ? compareCodePoints(left.operationId, right.operationId) : byDocument
  })
  const additions: GenericKnowledgeDocument[] = []
  let added = 0
  let replaced = 0
  let removed = 0
  for (const operation of sortedOperations) {
    const id = operationDocumentId(operation)
    const existing = byId.get(id)
    if (operation.kind === 'add') {
      if (existing !== undefined) throw new TypeError(`knowledge-maintenance: ${operation.operationId} cannot add existing document ${id}`)
      byId.set(id, operation.document)
      additions.push(operation.document)
      added += 1
      continue
    }
    if (existing === undefined) {
      throw new TypeError(`knowledge-maintenance: ${operation.operationId} cannot ${operation.kind} missing document ${id}`)
    }
    if (genericDocumentSha256(existing) !== operation.expectedDocumentSha256) {
      throw new TypeError(`knowledge-maintenance: ${operation.operationId} expected digest does not match document ${id}`)
    }
    if (operation.kind === 'remove') {
      byId.delete(id)
      removed += 1
    } else {
      byId.set(id, operation.document)
      replaced += 1
    }
  }
  additions.sort((left, right) => compareCodePoints(left.id, right.id))
  const candidate = baseline
    .filter(document => byId.has(document.id))
    .map(document => byId.get(document.id) as GenericKnowledgeDocument)
    .concat(additions)
  const corpusText = candidate.length === 0
    ? ''
    : `${candidate.map(renderGenericKnowledgeDocument).join('\n')}\n`
  const verified = parseGenericKnowledgeCorpus(corpusText, 'candidate corpus')
  const candidateMatches = verified.every((document, index) => {
    return genericDocumentSha256(document) === genericDocumentSha256(candidate[index] as GenericKnowledgeDocument)
  })
  /* v8 ignore next 3 -- the fixed renderer and parser above preserve every field used by the semantic digest. */
  if (verified.length !== candidate.length || !candidateMatches) {
    throw new TypeError('knowledge-maintenance: candidate corpus failed semantic verification')
  }
  return {
    corpusText,
    diffText: renderSourceDiff(request.corpusPath, baseline, candidate, sortedOperations),
    baseCorpusSha256,
    candidateCorpusSha256: maintenanceSha256(corpusText),
    documentSha256: Object.fromEntries(
      [...candidate]
        .sort((left, right) => compareCodePoints(left.id, right.id))
        .map(document => [document.id, genericDocumentSha256(document)]),
    ),
    documentCount: candidate.length,
    operationCounts: { added, replaced, removed },
  }
}

/** Publish one complete candidate directory through a sibling temporary directory. */
export async function writeKnowledgeMaterialization(
  outputDir: string,
  request: KnowledgeChangeRequest,
  proposal: KnowledgeProposal,
  baseCorpusPath: string,
): Promise<KnowledgeMaterializationManifest> {
  const result = materializeKnowledgeCorpus(await readFile(baseCorpusPath, 'utf8'), request, proposal)
  const manifest: KnowledgeMaterializationManifest = {
    formatVersion: 1,
    changeId: request.changeId,
    round: proposal.round,
    proposalSha256: maintenanceSha256(renderMaintenanceJson(proposal)),
    baseCorpusSha256: result.baseCorpusSha256,
    candidateCorpusSha256: result.candidateCorpusSha256,
    sourceDiffSha256: maintenanceSha256(result.diffText),
    documentSha256: result.documentSha256,
    documentCount: result.documentCount,
    operationCounts: result.operationCounts,
  }
  const parent = dirname(outputDir)
  await mkdir(parent, { recursive: true })
  const temporaryDir = await mkdtemp(join(parent, `.${basename(outputDir)}-`))
  try {
    await writeFile(join(temporaryDir, 'corpus.jsonl'), result.corpusText, { flag: 'wx' })
    await writeFile(join(temporaryDir, 'source.diff'), result.diffText, { flag: 'wx' })
    await writeFile(join(temporaryDir, 'materialization.json'), renderMaintenanceJson(manifest), { flag: 'wx' })
    const writtenCorpus = await readFile(join(temporaryDir, 'corpus.jsonl'), 'utf8')
    /* v8 ignore next 3 -- reaching this branch requires external mutation between the awaited write and immediate read. */
    if (maintenanceSha256(writtenCorpus) !== result.candidateCorpusSha256) {
      throw new TypeError('knowledge-maintenance: written candidate corpus digest does not match')
    }
    parseGenericKnowledgeCorpus(writtenCorpus, join(outputDir, 'corpus.jsonl'))
    await rename(temporaryDir, outputDir)
    return manifest
  } catch (error) {
    await rm(temporaryDir, { recursive: true, force: true })
    throw error
  }
}

function parseKnowledgeMaterializationManifest(text: string): KnowledgeMaterializationManifest {
  const subject = 'materialization manifest'
  const item = record(parseJson(text, subject), subject)
  exactFields(item, [
    'formatVersion', 'changeId', 'round', 'proposalSha256', 'baseCorpusSha256', 'candidateCorpusSha256',
    'sourceDiffSha256', 'documentSha256', 'documentCount', 'operationCounts',
  ], subject)
  maintenanceVersion(item, subject)
  const documentSha256 = record(item['documentSha256'], `${subject}.documentSha256`)
  for (const [id, value] of Object.entries(documentSha256)) digest(value, `${subject}.documentSha256.${id}`)
  return {
    formatVersion: 1,
    changeId: maintenanceChangeId(item['changeId'], `${subject}.changeId`),
    round: roundNumber(item['round'], `${subject}.round`),
    proposalSha256: digest(item['proposalSha256'], `${subject}.proposalSha256`),
    baseCorpusSha256: digest(item['baseCorpusSha256'], `${subject}.baseCorpusSha256`),
    candidateCorpusSha256: digest(item['candidateCorpusSha256'], `${subject}.candidateCorpusSha256`),
    sourceDiffSha256: digest(item['sourceDiffSha256'], `${subject}.sourceDiffSha256`),
    documentSha256: documentSha256 as Readonly<Record<string, string>>,
    documentCount: count(item['documentCount'], `${subject}.documentCount`),
    operationCounts: operationCounts(item['operationCounts'], `${subject}.operationCounts`),
  }
}

/** Verify and load an already published candidate directory. */
export async function loadKnowledgeMaterialization(outputDir: string): Promise<KnowledgeMaterializationManifest> {
  const [manifestText, corpusText, diffText] = await Promise.all([
    readFile(join(outputDir, 'materialization.json'), 'utf8'),
    readFile(join(outputDir, 'corpus.jsonl'), 'utf8'),
    readFile(join(outputDir, 'source.diff'), 'utf8'),
  ])
  const manifest = parseKnowledgeMaterializationManifest(manifestText)
  if (maintenanceSha256(corpusText) !== manifest.candidateCorpusSha256) {
    throw new TypeError('knowledge-maintenance: cached candidate corpus digest does not match its manifest')
  }
  if (maintenanceSha256(diffText) !== manifest.sourceDiffSha256) {
    throw new TypeError('knowledge-maintenance: cached source diff digest does not match its manifest')
  }
  const documents = parseGenericKnowledgeCorpus(corpusText, join(outputDir, 'corpus.jsonl'))
  if (documents.length !== manifest.documentCount) {
    throw new TypeError('knowledge-maintenance: cached candidate document count does not match its manifest')
  }
  for (const document of documents) {
    if (manifest.documentSha256[document.id] !== genericDocumentSha256(document)) {
      throw new TypeError(`knowledge-maintenance: cached document digest does not match ${document.id}`)
    }
  }
  if (Object.keys(manifest.documentSha256).length !== documents.length) {
    throw new TypeError('knowledge-maintenance: cached document digest set does not match the candidate corpus')
  }
  return manifest
}

/** Reuse an identical candidate directory or publish it once when absent. */
export async function ensureKnowledgeMaterialization(
  outputDir: string,
  request: KnowledgeChangeRequest,
  proposal: KnowledgeProposal,
  baseCorpusPath: string,
): Promise<KnowledgeMaterializationManifest> {
  const baseCorpusText = await readFile(baseCorpusPath, 'utf8')
  if (maintenanceSha256(baseCorpusText) !== request.baseCorpusSha256) {
    throw new TypeError(`knowledge-maintenance: ${request.changeId} baseline corpus digest has changed`)
  }
  let existing: KnowledgeMaterializationManifest | undefined
  try {
    existing = await loadKnowledgeMaterialization(outputDir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  if (existing === undefined) return writeKnowledgeMaterialization(outputDir, request, proposal, baseCorpusPath)
  const proposalSha256 = maintenanceSha256(renderMaintenanceJson(proposal))
  const operationCounts = {
    added: proposal.operations.filter(operation => operation.kind === 'add').length,
    replaced: proposal.operations.filter(operation => operation.kind === 'replace').length,
    removed: proposal.operations.filter(operation => operation.kind === 'remove').length,
  }
  if (existing.changeId !== request.changeId
    || existing.round !== proposal.round
    || existing.proposalSha256 !== proposalSha256
    || existing.baseCorpusSha256 !== request.baseCorpusSha256
    || existing.operationCounts.added !== operationCounts.added
    || existing.operationCounts.replaced !== operationCounts.replaced
    || existing.operationCounts.removed !== operationCounts.removed) {
    throw new TypeError('knowledge-maintenance: cached materialization belongs to different immutable inputs')
  }
  return existing
}
