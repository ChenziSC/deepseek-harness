import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { KnowledgeDocumentId } from '@deepseek-ai/dsh-experimental-knowledge'
import { afterEach, describe, expect, it, vi } from 'vitest'

const runtime = vi.hoisted(() => ({
  dispose: vi.fn(() => Promise.resolve()),
  loadDenseEncoder: vi.fn(() => Promise.resolve({
    embedDocuments(texts: readonly string[]) {
      return Promise.resolve(Float32Array.from(texts.flatMap(text => text.includes('new') ? [0, 1] : [1, 0])))
    },
    embedQuery() {
      return Promise.resolve(Float32Array.from([0, 1]))
    },
    dispose: runtime.dispose,
  })),
}))

vi.mock('../src/model-runtime.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../src/model-runtime.ts')>(),
  loadDenseEncoder: runtime.loadDenseEncoder,
}))
vi.mock('../src/tokenizer.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../src/tokenizer.ts')>(),
  loadBgeChunkTokenizer: vi.fn(() => Promise.resolve({
    countTokens: (text: string) => text.match(/\S+/gu)?.length ?? 0,
  })),
}))

import { buildKnowledgeIndex } from '../src/index-builder.ts'
import { knowledgeIndexFingerprint } from '../src/offline/maintenance/candidate-build.ts'
import { runApply, runBuildCandidate, runCompare } from '../src/offline/maintenance/cli-finalize.ts'
import { ensureKnowledgeMaterialization } from '../src/offline/maintenance/materialize.ts'
import {
  maintenanceSha256,
  renderMaintenanceJson,
  renderMaintenanceJsonl,
  type KnowledgeCandidateValidation,
  type KnowledgeDecision,
  type KnowledgePreflight,
  type KnowledgeValidationCase,
} from '../src/offline/maintenance/records.ts'
import {
  changeId,
  digest,
  preflight,
  proposal,
  request,
  review,
  sink,
  validationCase,
} from './maintenance-test-fixtures.ts'

const temporaryDirectories: string[] = []
const tokenizer = { countTokens: (text: string) => text.match(/\S+/gu)?.length ?? 0 }

afterEach(async () => {
  vi.clearAllMocks()
  await Promise.all(temporaryDirectories.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

async function approvedWorkspace(options: {
  readonly dense?: boolean
  readonly modelCache?: boolean
  readonly decision?: boolean
  readonly caches?: boolean
  readonly candidateDigest?: string
  readonly cases?: readonly KnowledgeValidationCase[]
} = {}) {
  const root = await mkdtemp(join(tmpdir(), 'knowledge-maintenance-finalize-'))
  temporaryDirectories.push(root)
  const corpusPath = join(root, 'knowledge', 'corpus.jsonl')
  const currentIndexDir = join(root, 'current-index')
  const changeDir = join(root, '.knowledge-maintenance', 'changes', changeId)
  const roundDir = join(changeDir, 'rounds', '001')
  const cacheRound = join(root, '.cache', 'maintenance', changeId, 'rounds', '001')
  const baseline = '{"id":"policy-old","title":"Policy","text":"Old text","source":"handbook","sourceVersion":"v1","validFrom":"2026-01-01T00:00:00.000Z"}\n'
  await mkdir(join(root, 'knowledge'), { recursive: true })
  await mkdir(roundDir, { recursive: true })
  await writeFile(corpusPath, baseline)
  let encoded = 0
  await buildKnowledgeIndex({
    corpusText: baseline,
    outputDir: currentIndexDir,
    tokenizer,
    chunking: { maxTokens: 16, overlapTokens: 0 },
    ...(options.dense
      ? {
        dense: {
          encoder: {
            embedDocuments(texts: readonly string[]) {
              encoded += texts.length
              return Promise.resolve(Float32Array.from(texts.flatMap(() => [1, 0])))
            },
          },
          batchSize: 2,
          modelId: 'model',
          revision: 'a'.repeat(40),
          dtype: 'q8' as const,
          dimensions: 2,
          denseIndex: 'exact' as const,
          vectorCacheDir: join(root, '.cache', 'vectors'),
        },
      }
      : {}),
  })
  expect(encoded).toBe(options.dense ? 1 : 0)
  const scopedRequest = {
    ...request,
    baseCorpusSha256: maintenanceSha256(baseline),
    currentIndexFingerprint: await knowledgeIndexFingerprint(currentIndexDir),
  }
  const proposalValue = proposal(scopedRequest.baseCorpusSha256)
  const proposalText = renderMaintenanceJson(proposalValue)
  const cases = options.cases ?? [{
    formatVersion: 1 as const,
    caseId: validationCase.caseId,
    category: 'target' as const,
    query: 'New text',
    maxResults: 5,
    requiredDocumentIds: [KnowledgeDocumentId('policy-old')],
  }]
  const casesText = renderMaintenanceJsonl(cases)
  const materialization = await ensureKnowledgeMaterialization(
    join(cacheRound, 'materialized'), scopedRequest, proposalValue, corpusPath,
  )
  const preflightValue = {
    ...preflight(
      proposalText,
      casesText,
      options.candidateDigest ?? materialization.candidateCorpusSha256,
    ),
    baseCorpusSha256: scopedRequest.baseCorpusSha256,
  }
  const preflightText = renderMaintenanceJson(preflightValue)
  const reviewValue = { ...review(), findings: [] }
  const reviewText = renderMaintenanceJson(reviewValue)
  const decision: KnowledgeDecision = {
    formatVersion: 1,
    changeId,
    round: 1,
    decision: 'approved',
    proposalSha256: maintenanceSha256(proposalText),
    preflightSha256: maintenanceSha256(preflightText),
    reviewSha256: maintenanceSha256(reviewText),
    recordedAt: '2026-09-11T10:00:00.000Z',
  }
  const config = {
    formatVersion: 1,
    corpusPath: 'knowledge/corpus.jsonl',
    currentIndexDir: 'current-index',
    cacheRoot: '.cache/maintenance',
    ...(options.modelCache === false ? {} : { modelCacheDir: 'models' }),
    ...(options.caches === false ? {} : {
      derivedCacheDir: '.cache/derived',
      vectorCacheDir: '.cache/vectors',
    }),
    coreValidationCasesPath: 'knowledge/core-cases.jsonl',
  }
  await mkdir(join(root, 'models'))
  await Promise.all([
    writeFile(join(root, 'maintenance.json'), JSON.stringify(config)),
    writeFile(join(root, 'knowledge', 'core-cases.jsonl'), ''),
    writeFile(join(changeDir, 'request.json'), renderMaintenanceJson(scopedRequest)),
    writeFile(join(changeDir, 'evidence.jsonl'), ''),
    writeFile(join(roundDir, 'proposal.json'), proposalText),
    writeFile(join(roundDir, 'validation-cases.jsonl'), casesText),
    writeFile(join(roundDir, 'preflight.json'), preflightText),
    writeFile(join(roundDir, 'review.json'), reviewText),
    ...(options.decision === false ? [] : [writeFile(join(changeDir, 'decision.json'), renderMaintenanceJson(decision))]),
  ])
  return {
    root,
    corpusPath,
    currentIndexDir,
    changeDir,
    roundDir,
    cacheRound,
    scopedRequest,
    proposalText,
    casesText,
    preflightValue,
    reviewText,
    decision,
    materialization,
  }
}

const args = (root: string) => ['--workspace', root, '--change', changeId]

describe('maintenance final-stage CLI commands', () => {
  it('requires a complete decision, matching materialization, and model cache for builds', async () => {
    const incomplete = await approvedWorkspace({ decision: false })
    await expect(runBuildCandidate(args(incomplete.root), sink())).rejects.toThrow('complete approved round')

    const mismatched = await approvedWorkspace({ candidateDigest: digest('0') })
    await expect(runBuildCandidate(args(mismatched.root), sink())).rejects.toThrow('cached candidate corpus')

    const missingModel = await approvedWorkspace({ modelCache: false })
    await expect(runBuildCandidate(args(missingModel.root), sink())).rejects.toThrow('modelCacheDir is required')

    const noCaches = await approvedWorkspace({ caches: false })
    await expect(runBuildCandidate(args(noCaches.root), sink())).resolves.toBe(0)
  })

  it('loads Dense encoder settings and rejects stale or corrupt reusable build reports', async () => {
    const dense = await approvedWorkspace({ dense: true })
    await expect(runBuildCandidate(args(dense.root), sink())).resolves.toBe(0)
    expect(runtime.loadDenseEncoder).toHaveBeenCalledOnce()
    expect(runtime.dispose).toHaveBeenCalledOnce()

    const reportPath = join(dense.cacheRound, 'candidate-build.json')
    const reportText = await readFile(reportPath, 'utf8')
    const report = JSON.parse(reportText) as Record<string, unknown>
    await writeFile(reportPath, JSON.stringify({ ...report, changeId: 'kc-20260911-other' }))
    await expect(runBuildCandidate(args(dense.root), sink())).rejects.toThrow('different immutable inputs')
    await writeFile(reportPath, reportText)
    await expect(runCompare(args(dense.root), sink(), sink())).resolves.toBe(0)

    const corrupt = await approvedWorkspace()
    await writeFile(join(corrupt.cacheRound, 'candidate-build.json'), '{')
    await expect(runBuildCandidate(args(corrupt.root), sink())).rejects.toThrow('not valid JSON')
  })

  it('returns a failed comparison summary and supports BM25 comparison without a model cache', async () => {
    const missing = KnowledgeDocumentId('missing')
    const target: KnowledgeValidationCase = {
      formatVersion: 1,
      caseId: 'missing-target' as KnowledgeValidationCase['caseId'],
      category: 'target',
      query: 'New text',
      maxResults: 5,
      requiredDocumentIds: [missing],
    }
    const failed = await approvedWorkspace({ cases: [target] })
    await runBuildCandidate(args(failed.root), sink())
    const stderr = sink()
    await expect(runCompare(args(failed.root), sink(), stderr)).resolves.toBe(2)
    expect(stderr.output).toContain('candidate validation failed')

    const noModel = await approvedWorkspace()
    await runBuildCandidate(args(noModel.root), sink())
    const config = JSON.parse(await readFile(join(noModel.root, 'maintenance.json'), 'utf8')) as Record<string, unknown>
    delete config['modelCacheDir']
    await writeFile(join(noModel.root, 'maintenance.json'), JSON.stringify(config))
    await expect(runCompare(args(noModel.root), sink(), sink())).resolves.toBe(0)
  })

  it('requires complete comparison inputs and rejects materialization drift before apply', async () => {
    const incomplete = await approvedWorkspace({ decision: false })
    await expect(runCompare(args(incomplete.root), sink(), sink())).rejects.toThrow('complete approved round')

    const value = await approvedWorkspace()
    await runBuildCandidate(args(value.root), sink())
    await runCompare(args(value.root), sink(), sink())
    const validationPath = join(value.changeDir, 'candidate-validation.json')
    const validation = JSON.parse(await readFile(validationPath, 'utf8')) as KnowledgeCandidateValidation
    const changedPreflight: KnowledgePreflight = { ...value.preflightValue, candidateCorpusSha256: digest('0') }
    const changedPreflightText = renderMaintenanceJson(changedPreflight)
    const changedDecision: KnowledgeDecision = {
      ...value.decision,
      preflightSha256: maintenanceSha256(changedPreflightText),
    }
    const changedDecisionText = renderMaintenanceJson(changedDecision)
    const changedValidation: KnowledgeCandidateValidation = {
      ...validation,
      candidateCorpusSha256: digest('0'),
      decisionSha256: maintenanceSha256(changedDecisionText),
    }
    await Promise.all([
      writeFile(join(value.roundDir, 'preflight.json'), changedPreflightText),
      writeFile(join(value.changeDir, 'decision.json'), changedDecisionText),
      writeFile(validationPath, renderMaintenanceJson(changedValidation)),
    ])
    await expect(runApply([
      ...args(value.root), '--confirm', changeId, '--operator', 'operator',
    ], sink())).rejects.toThrow('materialization does not match')
  })
})
