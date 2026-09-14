import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { KnowledgeDocumentId } from '@deepseek-ai/dsh-experimental-knowledge'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ensureKnowledgeMaterialization,
  genericDocumentSha256,
  loadKnowledgeMaterialization,
  materializeKnowledgeCorpus,
  renderGenericKnowledgeDocument,
  writeKnowledgeMaterialization,
} from '../src/offline/maintenance/materialize.ts'
import {
  KnowledgeClaimId,
  maintenanceSha256,
  renderMaintenanceJson,
  type GenericKnowledgeDocument,
  type KnowledgeChangeRequest,
  type KnowledgeProposal,
} from '../src/offline/maintenance/records.ts'
import {
  digest,
  oldDocument,
  proposal,
  replacementDocument,
  replacementOperation,
  request,
} from './maintenance-test-fixtures.ts'

const temporaryDirectories: string[] = []

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

describe('candidate corpus materialization', () => {
  it('replaces in place, removes documents, and appends additions by id', () => {
    const removed: GenericKnowledgeDocument = { id: KnowledgeDocumentId('remove-me'), text: 'Wrong' }
    const baseline = `${renderGenericKnowledgeDocument(oldDocument)}\n${renderGenericKnowledgeDocument(removed)}\n`
    const scopedRequest = { ...request, baseCorpusSha256: maintenanceSha256(baseline) }
    const value: KnowledgeProposal = {
      ...proposal(scopedRequest.baseCorpusSha256),
      operations: [
        { kind: 'add', operationId: 'add-z', document: { id: KnowledgeDocumentId('z-doc'), text: 'Z' }, claimIds: [KnowledgeClaimId('policy-current')] },
        { kind: 'remove', operationId: 'remove-wrong', documentId: removed.id, expectedDocumentSha256: genericDocumentSha256(removed), claimIds: [KnowledgeClaimId('policy-current')] },
        { kind: 'add', operationId: 'add-a', document: { id: KnowledgeDocumentId('a-doc'), text: 'A' }, claimIds: [KnowledgeClaimId('policy-current')] },
        replacementOperation(),
      ],
    }
    const result = materializeKnowledgeCorpus(baseline, scopedRequest, value)
    expect(result.corpusText.split('\n').filter(Boolean).map((line) => {
      return (JSON.parse(line) as { id: string }).id
    })).toEqual(['policy-old', 'a-doc', 'z-doc'])
    expect(result.operationCounts).toEqual({ added: 2, replaced: 1, removed: 1 })
    expect(result.diffText).toContain('-{"id":"policy-old"')
    expect(result.diffText).toContain('+{"id":"policy-old"')
    expect(result.documentSha256['policy-old']).toBe(genericDocumentSha256(replacementDocument))
  })

  it.each([
    ['baseline', (baseline: string, scopedRequest: KnowledgeChangeRequest) => materializeKnowledgeCorpus(`${baseline} `, scopedRequest, proposal(scopedRequest.baseCorpusSha256)), 'baseline corpus digest'],
    ['existing add', (baseline: string, scopedRequest: KnowledgeChangeRequest) => materializeKnowledgeCorpus(baseline, scopedRequest, {
      ...proposal(scopedRequest.baseCorpusSha256), operations: [{ kind: 'add', operationId: 'add-existing', document: oldDocument, claimIds: [KnowledgeClaimId('policy-current')] }],
    }), 'cannot add existing'],
    ['missing remove', (baseline: string, scopedRequest: KnowledgeChangeRequest) => materializeKnowledgeCorpus(baseline, scopedRequest, {
      ...proposal(scopedRequest.baseCorpusSha256), operations: [{ kind: 'remove', operationId: 'remove-missing', documentId: KnowledgeDocumentId('missing'), expectedDocumentSha256: digest('0'), claimIds: [KnowledgeClaimId('policy-current')] }],
    }), 'missing document'],
    ['document drift', (baseline: string, scopedRequest: KnowledgeChangeRequest) => materializeKnowledgeCorpus(baseline, scopedRequest, {
      ...proposal(scopedRequest.baseCorpusSha256), operations: [replacementOperation(digest('0'))],
    }), 'expected digest'],
  ])('rejects %s before publishing', (_name, run, message) => {
    const baseline = `${renderGenericKnowledgeDocument(oldDocument)}\n`
    const scopedRequest = { ...request, baseCorpusSha256: maintenanceSha256(baseline) }
    expect(() => run(baseline, scopedRequest)).toThrow(message)
  })

  it('publishes a complete candidate directory without changing the source', async () => {
    const root = await mkdtemp(join(tmpdir(), 'knowledge-materialize-'))
    temporaryDirectories.push(root)
    const corpusPath = join(root, 'corpus.jsonl')
    const outputDir = join(root, 'cache', '001')
    const baseline = `${renderGenericKnowledgeDocument(oldDocument)}\n`
    const scopedRequest = { ...request, baseCorpusSha256: maintenanceSha256(baseline) }
    await writeFile(corpusPath, baseline)
    const value = proposal(scopedRequest.baseCorpusSha256)
    const manifest = await writeKnowledgeMaterialization(outputDir, scopedRequest, value, corpusPath)
    expect(manifest.operationCounts.replaced).toBe(1)
    expect(manifest.proposalSha256).toBe(maintenanceSha256(renderMaintenanceJson(value)))
    expect(await readFile(corpusPath, 'utf8')).toBe(baseline)
    expect(await readFile(join(outputDir, 'corpus.jsonl'), 'utf8')).toContain('New text')
    await expect(writeKnowledgeMaterialization(outputDir, scopedRequest, value, corpusPath)).rejects.toThrow()
  })

  it('reuses a verified candidate and rejects cache corruption or baseline drift', async () => {
    const root = await mkdtemp(join(tmpdir(), 'knowledge-materialize-cache-'))
    temporaryDirectories.push(root)
    const corpusPath = join(root, 'corpus.jsonl')
    const outputDir = join(root, 'cache', '001')
    const baseline = `${renderGenericKnowledgeDocument(oldDocument)}\n`
    const scopedRequest = { ...request, baseCorpusSha256: maintenanceSha256(baseline) }
    const value = proposal(scopedRequest.baseCorpusSha256)
    await writeFile(corpusPath, baseline)
    const first = await ensureKnowledgeMaterialization(outputDir, scopedRequest, value, corpusPath)
    expect(await ensureKnowledgeMaterialization(outputDir, scopedRequest, value, corpusPath)).toEqual(first)
    expect(await loadKnowledgeMaterialization(outputDir)).toEqual(first)
    await writeFile(join(outputDir, 'source.diff'), 'tampered\n')
    await expect(loadKnowledgeMaterialization(outputDir)).rejects.toThrow('source diff digest')
    await rm(outputDir, { recursive: true, force: true })
    await ensureKnowledgeMaterialization(outputDir, scopedRequest, value, corpusPath)
    await writeFile(corpusPath, `${baseline} `)
    await expect(ensureKnowledgeMaterialization(outputDir, scopedRequest, value, corpusPath)).rejects.toThrow('baseline corpus digest')
  })
})
