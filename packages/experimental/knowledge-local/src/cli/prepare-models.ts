/** Standalone model cache preparation command for `dsh-knowledge`. */

import { parseArgs } from 'node:util'
import { prepareLocalModels } from '../prepare.ts'
import { BGE_RERANKER_MODEL_ID, BGE_RERANKER_REVISION } from '../reranker.ts'
import { BGE_M3_MODEL_ID, BGE_M3_REVISION } from '../tokenizer.ts'
import { required, type CliOutput } from './options.ts'

/**
 * Populate the explicit local Transformers.js model cache without downloading benchmark datasets.
 * @param argv - CLI flags after `prepare-models`.
 * @param stdout - output stream receiving the JSON summary.
 * @returns process exit code (0 on success).
 */
export async function runPrepareModels(argv: readonly string[], stdout: CliOutput): Promise<number> {
  const { values } = parseArgs({
    args: [...argv],
    allowPositionals: false,
    strict: true,
    options: {
      'model-cache-dir': { type: 'string' },
      'tokenizer-only': { type: 'boolean', default: false },
      'include-reranker': { type: 'boolean', default: false },
      'dense-model-id': { type: 'string', default: BGE_M3_MODEL_ID },
      'dense-model-revision': { type: 'string', default: BGE_M3_REVISION },
      'reranker-model-id': { type: 'string', default: BGE_RERANKER_MODEL_ID },
      'reranker-model-revision': { type: 'string', default: BGE_RERANKER_REVISION },
    },
  })
  const summary = await prepareLocalModels({
    modelCacheDir: required(values['model-cache-dir'], 'model-cache-dir'),
    includeDense: !values['tokenizer-only'],
    includeReranker: values['include-reranker'],
    denseModelId: required(values['dense-model-id'], 'dense-model-id'),
    denseModelRevision: required(values['dense-model-revision'], 'dense-model-revision'),
    rerankerModelId: required(values['reranker-model-id'], 'reranker-model-id'),
    rerankerModelRevision: required(values['reranker-model-revision'], 'reranker-model-revision'),
  })
  stdout.write(`${JSON.stringify(summary)}\n`)
  return 0
}
