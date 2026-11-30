import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  buildKnowledgeIndex: vi.fn(),
  loadDenseEncoder: vi.fn(),
  prepareLocalModels: vi.fn(),
  verifyKnowledgeIndex: vi.fn(),
  loadBgeChunkTokenizer: vi.fn(),
  encoderDispose: vi.fn(() => Promise.resolve()),
}))

vi.mock('../src/index-builder.ts', () => ({
  buildKnowledgeIndex: mocks.buildKnowledgeIndex,
}))
vi.mock('../src/index-format.ts', () => ({
  verifyKnowledgeIndex: mocks.verifyKnowledgeIndex,
}))
vi.mock('../src/model-runtime.ts', () => ({
  BGE_DENSE_DTYPE: 'q8',
  BGE_DENSE_MODEL_FILE: 'onnx/model_quantized.onnx',
  BGE_QUERY_PREFIX: '',
  DEFAULT_DENSE_MAX_TOKENS: 512,
  loadDenseEncoder: mocks.loadDenseEncoder,
}))
vi.mock('../src/prepare.ts', () => ({
  prepareLocalModels: mocks.prepareLocalModels,
}))
vi.mock('../src/tokenizer.ts', () => ({
  BGE_M3_MODEL_ID: 'dense-default',
  BGE_M3_REVISION: 'a'.repeat(40),
  loadBgeChunkTokenizer: mocks.loadBgeChunkTokenizer,
}))

import { runCli } from '../src/cli.ts'

const temporaryDirectories: string[] = []

function sink(isTTY?: boolean): { output: string; isTTY?: boolean; write: (chunk: string | Uint8Array) => boolean } {
  const target = {
    output: '',
    ...(isTTY === undefined ? {} : { isTTY }),
    write(chunk: string | Uint8Array): boolean {
      target.output += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
      return true
    },
  }
  return target
}

function manifest() {
  return {
    formatVersion: 4 as const,
    createdBy: { package: '@deepseek-ai/dsh-knowledge-local' as const, version: 'test' },
    build: { durationMs: 1 },
    corpus: { sha256: 'a'.repeat(64), documentCount: 1, chunkCount: 1, scriptProfile: 'latin' as const, documentMetadata: 'source-version-validity-v1' as const },
    chunking: { tokenizerModelId: 'model', tokenizerRevision: 'a'.repeat(40), maxTokens: 8, overlapTokens: 0, strategy: 'markdown-structure-v1' as const },
    bm25: { analyzer: 'english-v1' as const, implementation: 'sqlite-fts5' as const },
    payloads: [{ path: 'knowledge.sqlite', bytes: 10, sha256: 'b'.repeat(64) }],
  }
}

async function tempCorpus(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-knowledge-cli-'))
  temporaryDirectories.push(dir)
  const corpus = join(dir, 'corpus.jsonl')
  await writeFile(corpus, '{"id":"doc-1","text":"alpha"}\n')
  return corpus
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.loadBgeChunkTokenizer.mockResolvedValue({ countTokens: (text: string) => text.split(/\s+/u).length })
  mocks.loadDenseEncoder.mockResolvedValue({
    embedDocuments: vi.fn(async (texts: readonly string[]) => new Float32Array(texts.length)),
    dispose: mocks.encoderDispose,
  })
  mocks.buildKnowledgeIndex.mockResolvedValue(manifest())
  mocks.verifyKnowledgeIndex.mockResolvedValue(manifest())
  mocks.prepareLocalModels.mockResolvedValue({
    cacheDir: '/models',
    tokenizer: { id: 'dense-default', revision: 'a'.repeat(40) },
  })
})

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

describe('dsh-knowledge command execution', () => {
  it('runs prepare-models with default and explicit flags', async () => {
    const stdout = sink()
    expect(await runCli(['prepare-models', '--model-cache-dir', '/models'], stdout, sink())).toBe(0)
    expect(mocks.prepareLocalModels).toHaveBeenCalledWith(expect.objectContaining({
      modelCacheDir: '/models',
      includeDense: true,
      includeReranker: false,
    }))
    expect(JSON.parse(stdout.output)).toMatchObject({ cacheDir: '/models' })

    expect(await runCli([
      'prepare-models', '--model-cache-dir', '/models', '--tokenizer-only', '--include-reranker',
    ], sink(), sink())).toBe(0)
    expect(mocks.prepareLocalModels).toHaveBeenLastCalledWith(expect.objectContaining({
      includeDense: false,
      includeReranker: true,
    }))
  })

  it('runs BM25 and Dense index builds without loading an unused encoder', async () => {
    const corpus = await tempCorpus()
    const bm25Stdout = sink()
    expect(await runCli([
      'index', '--corpus', corpus, '--output', `${corpus}.bm25`, '--model-cache-dir', '/models',
      '--components', 'bm25', '--analyzer', 'english-v1',
    ], bm25Stdout, sink())).toBe(0)
    expect(mocks.loadDenseEncoder).not.toHaveBeenCalled()
    expect(JSON.parse(bm25Stdout.output)).toMatchObject({ documentCount: 1, chunkCount: 1, payloadBytes: 10 })

    const denseStdout = sink()
    expect(await runCli([
      'index', '--corpus', corpus, '--output', `${corpus}.dense`, '--model-cache-dir', '/models',
      '--components', 'bm25,dense', '--derived-cache-dir', '/derived',
      '--vector-cache-dir', '/vectors', '--import-vectors-from', '/source',
    ], denseStdout, sink())).toBe(0)
    const denseCall = mocks.buildKnowledgeIndex.mock.calls[1]?.[0] as {
      readonly derivedCacheDir?: string
      readonly dense?: { readonly vectorCacheDir?: string; readonly importVectorsFrom?: string }
    } | undefined
    expect(denseCall?.derivedCacheDir).toBe('/derived')
    expect(denseCall?.dense).toMatchObject({
      vectorCacheDir: '/vectors',
      importVectorsFrom: '/source',
    })
  })

  it('loads the Dense encoder lazily on first batch and disposes it after build', async () => {
    const corpus = await tempCorpus()
    mocks.buildKnowledgeIndex.mockImplementationOnce(async (options: {
      readonly dense?: { readonly encoder: { embedDocuments: (texts: readonly string[]) => Promise<Float32Array> } }
    }) => {
      await options.dense?.encoder.embedDocuments(['alpha'])
      await options.dense?.encoder.embedDocuments(['beta'])
      return manifest()
    })
    expect(await runCli([
      'index', '--corpus', corpus, '--output', `${corpus}.dense`, '--model-cache-dir', '/models',
      '--components', 'bm25,dense',
    ], sink(), sink())).toBe(0)
    expect(mocks.loadDenseEncoder).toHaveBeenCalledTimes(1)
    expect(mocks.encoderDispose).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['\n', 'exact'],
    ['e\n', 'exact'],
    ['h\n', 'hnsw'],
    ['both\n', 'both'],
  ])('handles interactive Dense index choice %j -> %s', async (input, expected) => {
    const corpus = await tempCorpus()
    let chosen: string | undefined
    mocks.buildKnowledgeIndex.mockImplementationOnce(async (options: {
      readonly dense?: { readonly selectIndex?: (plan: unknown) => Promise<string> }
    }) => {
      chosen = await options.dense?.selectIndex?.({
        documentCount: 1,
        chunkCount: 1,
        dimensions: 1024,
        scanElements: 1024,
        exactScanMaxElements: 50_000_000,
        requestedIndex: 'auto',
        recommendedIndex: 'exact',
        estimatedExactBytes: 4096,
        estimatedHnswBytes: 4224,
        estimatedBothBytes: 8320,
      })
      return {
        ...manifest(),
        dense: { resolvedIndex: chosen, recommendedIndex: 'exact' },
      }
    })
    const stdout = sink(true)
    const stderr = sink(true)
    const stdin = Object.assign(Readable.from([input]), { isTTY: true })
    expect(await runCli([
      'index', '--corpus', corpus, '--output', `${corpus}.index`, '--model-cache-dir', '/models',
      '--components', 'bm25,dense',
    ], stdout, stderr, stdin)).toBe(0)
    expect(chosen).toBe(expected)
    expect(stderr.output).toContain('Choose [Enter=exact')
  })

  it('verifies an index and reports payload digests', async () => {
    const stdout = sink()
    expect(await runCli(['verify', '--index', '/idx'], stdout, sink())).toBe(0)
    expect(mocks.verifyKnowledgeIndex).toHaveBeenCalledWith('/idx')
    expect(JSON.parse(stdout.output)).toMatchObject({
      index: '/idx',
      payloads: [{ path: 'knowledge.sqlite', bytes: 10 }],
    })
  })

  it.each([
    [['index', '--components', 'other'], '--components must be bm25 or bm25,dense'],
    [['index', '--analyzer', 'other'], '--analyzer must be english-v1 or mixed-zh-en-v1'],
    [['index', '--chunking-strategy', 'other'], '--chunking-strategy must be token-window-v1 or markdown-structure-v1'],
    [['index', '--dense-index', 'other'], '--dense-index must be auto, exact, hnsw, or both'],
    [['index', '--corpus', '/c', '--output', '/o', '--model-cache-dir', '/m', '--vector-cache-dir', '/v'], '--vector-cache-dir and --import-vectors-from require --components bm25,dense'],
    [['index', '--corpus', '/c', '--output', '/o', '--model-cache-dir', '/m', '--components', 'bm25,dense', '--import-vectors-from', '/s'], '--import-vectors-from requires --vector-cache-dir'],
  ])('rejects invalid index arguments %j', async (args, message) => {
    const stderr = sink()
    expect(await runCli(args, sink(), stderr)).toBe(2)
    expect(stderr.output).toContain(message)
  })

  it('reports unknown commands and non-Error failures', async () => {
    const stderr = sink()
    expect(await runCli(['unknown'], sink(), stderr)).toBe(2)
    expect(stderr.output).toContain('unknown command "unknown"')

    stderr.output = ''
    mocks.verifyKnowledgeIndex.mockRejectedValueOnce('plain failure')
    expect(await runCli(['verify', '--index', '/idx'], sink(), stderr)).toBe(2)
    expect(stderr.output).toContain('plain failure')
  })
})
