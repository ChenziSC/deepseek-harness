import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BGE_DENSE_DTYPE, BGE_DENSE_MODEL_FILE } from '../src/model-runtime.ts'
import { prepareLocalModels, type PrepareLocalModelsDependencies } from '../src/prepare.ts'
import { BGE_RERANKER_DTYPE, BGE_RERANKER_MODEL_ID, BGE_RERANKER_REVISION } from '../src/reranker.ts'
import { BGE_M3_MODEL_ID, BGE_M3_REVISION } from '../src/tokenizer.ts'

const temporaryDirectories: string[] = []

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-knowledge-prepare-'))
  temporaryDirectories.push(dir)
  return dir
}

describe('prepareLocalModels', () => {
  it('populates tokenizer and Dense model by default without loading the reranker', async () => {
    const cacheDir = join(await tempDir(), 'models')
    const deps: PrepareLocalModelsDependencies = {
      prepareTokenizer: vi.fn(() => Promise.resolve()),
      prepareDenseModel: vi.fn(() => Promise.resolve()),
      prepareRerankerModel: vi.fn(() => Promise.resolve()),
    }

    const summary = await prepareLocalModels({ modelCacheDir: cacheDir }, deps)

    expect((await stat(cacheDir)).isDirectory()).toBe(true)
    expect(deps.prepareTokenizer).toHaveBeenCalledWith(cacheDir, BGE_M3_MODEL_ID, BGE_M3_REVISION)
    expect(deps.prepareDenseModel).toHaveBeenCalledWith(cacheDir, BGE_M3_MODEL_ID, BGE_M3_REVISION)
    expect(deps.prepareRerankerModel).not.toHaveBeenCalled()
    expect(summary).toEqual({
      cacheDir,
      tokenizer: { id: BGE_M3_MODEL_ID, revision: BGE_M3_REVISION },
      dense: {
        id: BGE_M3_MODEL_ID,
        revision: BGE_M3_REVISION,
        dtype: BGE_DENSE_DTYPE,
        modelFile: BGE_DENSE_MODEL_FILE,
      },
    })
  })

  it('supports tokenizer-only and optional reranker preparation', async () => {
    const cacheDir = await tempDir()
    const deps: PrepareLocalModelsDependencies = {
      prepareTokenizer: vi.fn(() => Promise.resolve()),
      prepareDenseModel: vi.fn(() => Promise.resolve()),
      prepareRerankerModel: vi.fn(() => Promise.resolve()),
    }

    const summary = await prepareLocalModels({
      modelCacheDir: cacheDir,
      includeDense: false,
      includeReranker: true,
    }, deps)

    expect(deps.prepareTokenizer).toHaveBeenCalledTimes(1)
    expect(deps.prepareDenseModel).not.toHaveBeenCalled()
    expect(deps.prepareRerankerModel).toHaveBeenCalledWith(cacheDir, BGE_RERANKER_MODEL_ID, BGE_RERANKER_REVISION)
    expect(summary).toEqual({
      cacheDir,
      tokenizer: { id: BGE_M3_MODEL_ID, revision: BGE_M3_REVISION },
      reranker: {
        id: BGE_RERANKER_MODEL_ID,
        revision: BGE_RERANKER_REVISION,
        dtype: BGE_RERANKER_DTYPE,
      },
    })
  })

  it('rejects a blank modelCacheDir', async () => {
    await expect(prepareLocalModels({ modelCacheDir: '   ' })).rejects.toThrow('modelCacheDir must be non-empty')
  })
})
