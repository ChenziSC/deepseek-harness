import { beforeEach, describe, expect, it, vi } from 'vitest'
import { changeId, digest, proposal, request, sink, validationCase } from './maintenance-test-fixtures.ts'

const mocks = vi.hoisted(() => ({
  mkdir: vi.fn(),
  readFile: vi.fn(),
  rm: vi.fn(),
  writeFile: vi.fn(),
  fingerprint: vi.fn(),
  assertCorpusPathClean: vi.fn(),
  loadMaintenanceWorkspace: vi.fn(),
  parseCommonOptions: vi.fn(),
  parseCreateOptions: vi.fn(),
  readGit: vi.fn(),
  withLock: vi.fn((_argv: readonly string[], task: () => Promise<number>) => task()),
  parseConfig: vi.fn(),
  materialize: vi.fn(),
  preflight: vi.fn(),
  deriveState: vi.fn(),
}))

vi.mock('node:fs/promises', async importOriginal => ({
  ...await importOriginal<typeof import('node:fs/promises')>(),
  mkdir: mocks.mkdir,
  readFile: mocks.readFile,
  rm: mocks.rm,
  writeFile: mocks.writeFile,
}))
vi.mock('../src/offline/maintenance/candidate-build.ts', () => ({ knowledgeIndexFingerprint: mocks.fingerprint }))
vi.mock('../src/offline/maintenance/cli-support.ts', () => ({
  assertCorpusPathClean: mocks.assertCorpusPathClean,
  loadMaintenanceWorkspace: mocks.loadMaintenanceWorkspace,
  parseCommonOptions: mocks.parseCommonOptions,
  parseCreateOptions: mocks.parseCreateOptions,
  readGit: mocks.readGit,
  withMaintenanceCommandLock: mocks.withLock,
}))
vi.mock('../src/offline/maintenance/cli-finalize.ts', () => ({
  runApply: vi.fn(), runBuildCandidate: vi.fn(), runCompare: vi.fn(),
}))
vi.mock('../src/offline/maintenance/evidence.ts', () => ({ createWorkspaceEvidenceReader: vi.fn() }))
vi.mock('../src/offline/maintenance/input-records.ts', () => ({ parseKnowledgeMaintenanceConfig: mocks.parseConfig }))
vi.mock('../src/offline/maintenance/materialize.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../src/offline/maintenance/materialize.ts')>(),
  ensureKnowledgeMaterialization: mocks.materialize,
}))
vi.mock('../src/offline/maintenance/preflight.ts', () => ({ runKnowledgePreflight: mocks.preflight }))
vi.mock('../src/offline/maintenance/state.ts', () => ({ deriveKnowledgeChangeState: mocks.deriveState }))

import { runMaintenanceCli } from '../src/maintenance-cli.ts'

beforeEach(() => {
  vi.clearAllMocks()
  mocks.mkdir.mockResolvedValue(undefined)
  mocks.rm.mockResolvedValue(undefined)
  mocks.writeFile.mockResolvedValue(undefined)
  mocks.assertCorpusPathClean.mockResolvedValue(undefined)
  mocks.withLock.mockImplementation((_argv: readonly string[], task: () => Promise<number>) => task())
  mocks.parseConfig.mockReturnValue({
    formatVersion: 1,
    corpusPath: 'corpus.jsonl',
    currentIndexDir: 'index',
    cacheRoot: 'cache',
    coreValidationCasesPath: 'cases.jsonl',
    embeddingBatchSize: 32,
    maxReviewRounds: 3,
    targetMaxRank: 5,
    maxRecall10Regression: 0.01,
    maxNdcg10Regression: 0.01,
  })
})

describe('maintenance CLI failure cleanup', () => {
  it('removes a partial change directory when immutable record creation fails', async () => {
    mocks.parseCreateOptions.mockReturnValue({
      workspace: '/workspace', changeId, summary: 'summary', intent: 'intent', requestedBy: 'requester',
    })
    mocks.readFile.mockResolvedValueOnce('{}').mockResolvedValueOnce('corpus\n')
    mocks.readGit.mockResolvedValueOnce(`${'a'.repeat(40)}\n`).mockResolvedValueOnce('corpus\n')
    mocks.fingerprint.mockResolvedValue(digest('1'))
    mocks.mkdir.mockImplementation(async (path: string) => {
      if (path.endsWith('/rounds')) throw new Error('mkdir failed')
    })
    const stderr = sink()
    expect(await runMaintenanceCli(['create'], sink(), stderr)).toBe(2)
    expect(stderr.output).toContain('mkdir failed')
    expect(mocks.rm).toHaveBeenCalledWith(
      '/workspace/.knowledge-maintenance/changes/kc-20260911-policy-refresh',
      { recursive: true, force: true },
    )
  })

  it('formats non-Error failures without losing their value', async () => {
    mocks.withLock.mockRejectedValueOnce('stopped')
    const stderr = sink()
    expect(await runMaintenanceCli(['create'], sink(), stderr)).toBe(2)
    expect(stderr.output).toContain('stopped')
  })

  it('rejects a candidate digest that changes between preflight and cache publication', async () => {
    const proposalValue = proposal()
    mocks.parseCommonOptions.mockReturnValue({ workspace: '/workspace', changeId, round: 1 })
    mocks.loadMaintenanceWorkspace.mockResolvedValue({
      config: { cacheRoot: 'cache', corpusPath: 'corpus.jsonl', maxReviewRounds: 3 },
      changeDir: '/workspace/change',
      snapshot: {
        request,
        evidence: [],
        rounds: [{
          round: 1,
          proposal: proposalValue,
          proposalText: '{}',
          validationCases: [validationCase],
          validationCasesText: '{}\n',
        }],
      },
    })
    mocks.readFile.mockResolvedValue('corpus\n')
    mocks.preflight.mockResolvedValue({
      preflight: { passed: true, checks: [] },
      materialization: { candidateCorpusSha256: digest('1') },
    })
    mocks.materialize.mockResolvedValue({ candidateCorpusSha256: digest('2') })
    const stderr = sink()
    expect(await runMaintenanceCli(['preflight'], sink(), stderr)).toBe(2)
    expect(stderr.output).toContain('candidate materialization digest changed')
  })
})
