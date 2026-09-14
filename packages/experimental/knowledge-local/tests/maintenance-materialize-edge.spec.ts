import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ensureKnowledgeMaterialization,
  genericDocumentSha256,
  loadKnowledgeMaterialization,
  materializeKnowledgeCorpus,
  parseGenericKnowledgeCorpus,
  renderGenericKnowledgeDocument,
  writeKnowledgeMaterialization,
} from '../src/offline/maintenance/materialize.ts'
import {
  KnowledgeClaimId,
  maintenanceSha256,
  type KnowledgeProposal,
} from '../src/offline/maintenance/records.ts'
import {
  changeId,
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

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'knowledge-materialize-edge-'))
  temporaryDirectories.push(root)
  const corpusPath = join(root, 'corpus.jsonl')
  const outputDir = join(root, 'candidate')
  const baseline = `${renderGenericKnowledgeDocument(oldDocument)}\n`
  const scopedRequest = { ...request, baseCorpusSha256: maintenanceSha256(baseline) }
  const value = proposal(scopedRequest.baseCorpusSha256)
  await writeFile(corpusPath, baseline)
  return { root, corpusPath, outputDir, baseline, scopedRequest, value }
}

describe('candidate materialization edge validation', () => {
  it('rejects duplicate corpus ids and mismatched change identity', () => {
    const line = renderGenericKnowledgeDocument(oldDocument)
    expect(() => parseGenericKnowledgeCorpus(`${line}\n${line}\n`, 'duplicate.jsonl')).toThrow('duplicate document id')
    const baseline = `${line}\n`
    const scopedRequest = { ...request, baseCorpusSha256: maintenanceSha256(baseline) }
    expect(() => materializeKnowledgeCorpus(baseline, scopedRequest, {
      ...proposal(scopedRequest.baseCorpusSha256),
      changeId: 'kc-20260911-other' as typeof changeId,
    })).toThrow('changeId')
  })

  it('renders an empty diff and corpus and orders same-document operations deterministically', () => {
    const baseline = `${renderGenericKnowledgeDocument(oldDocument)}\n`
    const scopedRequest = { ...request, baseCorpusSha256: maintenanceSha256(baseline) }
    const empty: KnowledgeProposal = { ...proposal(scopedRequest.baseCorpusSha256), operations: [] }
    expect(materializeKnowledgeCorpus(baseline, scopedRequest, empty).diffText).toBe('')

    const remove: KnowledgeProposal = {
      ...empty,
      operations: [{
        kind: 'remove',
        operationId: 'remove-policy',
        documentId: oldDocument.id,
        expectedDocumentSha256: genericDocumentSha256(oldDocument),
        claimIds: [KnowledgeClaimId('policy-current')],
      }],
    }
    expect(materializeKnowledgeCorpus(baseline, scopedRequest, remove)).toMatchObject({
      corpusText: '', operationCounts: { removed: 1 },
    })

    const repeated: KnowledgeProposal = {
      ...empty,
      operations: [
        { ...replacementOperation(), operationId: 'z-replace' },
        { ...replacementOperation(), operationId: 'a-replace' },
      ],
    }
    expect(() => materializeKnowledgeCorpus(baseline, scopedRequest, repeated)).toThrow('expected digest')
  })

  it('rejects every independently corrupt cache artifact', async () => {
    const corpus = await fixture()
    const manifest = await writeKnowledgeMaterialization(
      corpus.outputDir,
      corpus.scopedRequest,
      corpus.value,
      corpus.corpusPath,
    )
    const manifestPath = join(corpus.outputDir, 'materialization.json')
    const originalManifest = await readFile(manifestPath, 'utf8')

    await writeFile(join(corpus.outputDir, 'corpus.jsonl'), `${renderGenericKnowledgeDocument(replacementDocument)} `)
    await expect(loadKnowledgeMaterialization(corpus.outputDir)).rejects.toThrow('candidate corpus digest')
    await writeFile(join(corpus.outputDir, 'corpus.jsonl'), `${renderGenericKnowledgeDocument(replacementDocument)}\n`)

    await writeFile(manifestPath, JSON.stringify({ ...manifest, documentCount: 2 }))
    await expect(loadKnowledgeMaterialization(corpus.outputDir)).rejects.toThrow('document count')
    await writeFile(manifestPath, JSON.stringify({ ...manifest, documentSha256: { [oldDocument.id]: '0'.repeat(64) } }))
    await expect(loadKnowledgeMaterialization(corpus.outputDir)).rejects.toThrow('document digest does not match')
    await writeFile(manifestPath, JSON.stringify({
      ...manifest,
      documentSha256: { ...manifest.documentSha256, extra: '0'.repeat(64) },
    }))
    await expect(loadKnowledgeMaterialization(corpus.outputDir)).rejects.toThrow('digest set')
    await writeFile(manifestPath, originalManifest)
    await expect(loadKnowledgeMaterialization(corpus.outputDir)).resolves.toEqual(manifest)
  })

  it('rejects unreadable and mismatched existing candidate directories', async () => {
    const unreadable = await fixture()
    await mkdir(unreadable.outputDir)
    await mkdir(join(unreadable.outputDir, 'materialization.json'))
    await Promise.all([
      writeFile(join(unreadable.outputDir, 'corpus.jsonl'), ''),
      writeFile(join(unreadable.outputDir, 'source.diff'), ''),
    ])
    await expect(ensureKnowledgeMaterialization(
      unreadable.outputDir,
      unreadable.scopedRequest,
      unreadable.value,
      unreadable.corpusPath,
    )).rejects.toThrow()

    const mismatched = await fixture()
    await writeKnowledgeMaterialization(
      mismatched.outputDir,
      mismatched.scopedRequest,
      mismatched.value,
      mismatched.corpusPath,
    )
    await expect(ensureKnowledgeMaterialization(
      mismatched.outputDir,
      mismatched.scopedRequest,
      { ...mismatched.value, round: 2 },
      mismatched.corpusPath,
    )).rejects.toThrow('different immutable inputs')
  })
})
