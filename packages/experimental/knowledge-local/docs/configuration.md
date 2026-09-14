# Integration and configuration

English | [中文](configuration.zh.md)

This reference lists caller-visible configuration for the local provider and its offline commands. Paths passed to the Loader are resolved from the runtime process working directory. Paths in `maintenance.json` are resolved from the maintenance workspace and must not escape it.

## Runtime provider configuration

```yaml
- id: knowledge-local
  name: '@deepseek-ai/dsh-experimental-knowledge-local'
  config:
    indexDir: ./index
    verifyPayloadHashes: false
    defaultRetrieval: auto
    defaultDenseIndex: auto
    defaultRerank: off
    allowedRetrieval: [bm25, dense, hybrid]
    allowedDenseIndexes: [exact, hnsw]
    allowedRerank: true
    candidateCount: 50
    rerankerCandidateCount: 20
    adaptiveRerankMinScoreGapRatio: 0.15
    adjacentChunkCount: 1
    rrfK: 60
    modelCacheDir: ./model-cache
    denseModelId: onnx-community/bge-m3-ONNX
    denseModelRevision: 25b9af8e87a38eb120cfe87125383677b9cd309e
    denseDtype: q8
    denseModelFile: onnx/model_quantized.onnx
    denseDimensions: 1024
    denseQueryPrefix: ''
    hnswExpansionSearch: 1024
    denseMaxTokens: 512
    rerankerModelId: onnx-community/bge-reranker-v2-m3-ONNX
    rerankerModelRevision: 6f5ff65298512715a1e669753bc754d2bc8f367b
    rerankerDtype: q8
    rerankerBatchSize: 8
    rerankerMaxTokens: 512
```

| Field | Type | Default | Constraint and effect |
| --- | --- | --- | --- |
| `indexDir` | string | Required | Non-empty directory containing one completed immutable index |
| `verifyPayloadHashes` | boolean | `false` | Recompute every payload SHA-256 during activation instead of validating recorded sizes only |
| `defaultRetrieval` | `auto`, `bm25`, `dense`, `hybrid` | `auto` | Concrete value must also appear in `allowedRetrieval` |
| `defaultDenseIndex` | `auto`, `exact`, `hnsw` | `auto` | Concrete value must also appear in `allowedDenseIndexes` when Dense is allowed |
| `defaultRerank` | `on`, `off` | `off` | Cannot be `on` when `allowedRerank` is false |
| `allowedRetrieval` | array | `[bm25,dense,hybrid]` | Non-empty deployment policy; Dense or Hybrid requires at least one allowed Dense index |
| `allowedDenseIndexes` | array of `exact`, `hnsw` | `[exact,hnsw]` | May be empty only when `allowedRetrieval` contains BM25 alone |
| `allowedRerank` | boolean | `true` | Controls whether callers may request `on` or `auto` reranking |
| `candidateCount` | positive integer | `50` | Recall depth and maximum permitted `maxResults` |
| `rerankerCandidateCount` | positive integer | `20` | Resolved value is capped at `candidateCount` |
| `adaptiveRerankMinScoreGapRatio` | number | `0.15` | Inclusive range 0–1; `auto` reranks when the normalized top-two gap is below this value |
| `adjacentChunkCount` | `0` or `1` | `1` | Adds at most one same-document chunk before and after each hit |
| `rrfK` | positive integer | `60` | Reciprocal Rank Fusion constant used by Hybrid retrieval |
| `modelCacheDir` | string | None | Required when Dense/Hybrid is allowed or `allowedRerank` is true; runtime loads local files only |
| `denseModelId` | string | `onnx-community/bge-m3-ONNX` | Must match the index manifest |
| `denseModelRevision` | 40-character lowercase SHA | `25b9af8e87a38eb120cfe87125383677b9cd309e` | Must match the index manifest |
| `denseDtype` | `q8` | `q8` | Fixed by this implementation |
| `denseModelFile` | `onnx/model_quantized.onnx` | Same | Fixed by this implementation |
| `denseDimensions` | positive integer | `1024` | Must match the index manifest and model output |
| `denseQueryPrefix` | string | Empty string | Must match the index manifest |
| `hnswExpansionSearch` | positive integer | `1024` | USearch query expansion for HNSW retrieval |
| `denseMaxTokens` | integer 1–8192 | `512` | Query and document Dense model input limit; must match the index manifest |
| `rerankerModelId` | string | `onnx-community/bge-reranker-v2-m3-ONNX` | Local cross-encoder repository |
| `rerankerModelRevision` | 40-character lowercase SHA | `6f5ff65298512715a1e669753bc754d2bc8f367b` | Immutable reranker revision |
| `rerankerDtype` | `q8` | `q8` | Fixed by this implementation |
| `rerankerBatchSize` | positive integer | `8` | Candidate pairs per inference batch |
| `rerankerMaxTokens` | integer 1–512 | `512` | Maximum tokens in one query/candidate pair |

A BM25-only deployment should set `allowedRetrieval: [bm25]` and `allowedRerank: false`; it then needs no runtime `modelCacheDir`.

## Search request

Consumers call `ctx.knowledge.search` with these fields:

| Field | Type | Default | Constraint and effect |
| --- | --- | --- | --- |
| `query` | string | Required | Trimmed value must be non-empty |
| `maxResults` | positive integer | Required | Must not exceed provider `candidateCount` |
| `strategy.retrieval` | `auto`, `bm25`, `dense`, `hybrid` | Provider `defaultRetrieval` | Concrete values must be allowed by deployment policy |
| `strategy.denseIndex` | `auto`, `exact`, `hnsw` | Provider `defaultDenseIndex` | Meaningful only for Dense or Hybrid; concrete BM25 selection is invalid |
| `strategy.rerank` | `auto`, `on`, `off` | Provider `defaultRerank` | `auto` uses the adaptive score-gap rule |
| `asOf` | RFC 3339 string | Current time captured once | Requires an explicit timezone and at most millisecond precision |

The response contains `hits` and the resolved `strategy`. Every hit contains `documentId`, `chunkId`, `text`, and `score`, with optional `title`, `sectionPath`, `previousText`, `nextText`, `source`, `sourceVersion`, `validFrom`, `validUntil`, and `supersedes`. Scores are comparable only within one response and should not be exposed as factual confidence.

## Generic JSONL corpus

Each non-empty line is one object:

```json
{"id":"policy-v2","title":"Example","text":"Non-empty body","source":"fixture","sourceVersion":"2","validFrom":"2026-01-01T00:00:00Z","validUntil":"2027-01-01T00:00:00Z","supersedes":"policy-v1"}
```

| Field | Required | Constraint |
| --- | --- | --- |
| `id` | Yes | Non-empty and unique within the corpus |
| `text` | Yes | Non-empty body |
| `title` | No | String included in BM25 and Dense retrieval text |
| `source` | No | Opaque display label; not assumed to be a URL or path |
| `sourceVersion` | No | Non-empty opaque source version |
| `validFrom` | No | Inclusive RFC 3339 instant with explicit timezone |
| `validUntil` | No | Exclusive RFC 3339 instant later than `validFrom` when both exist |
| `supersedes` | No | Identifier of the directly replaced document; cannot equal `id` |

Unknown fields are rejected. `supersedes` is metadata and does not hide the replaced document; use validity fields or a remove operation when the old document must stop being retrieved.

## `dsh-knowledge index`

Builds one complete immutable BM25 or BM25-plus-Dense index.

| Option | Default | Constraint and effect |
| --- | --- | --- |
| `--corpus` | Required | JSONL or gzipped JSONL input |
| `--corpus-format` | `generic` | `generic`, `scifact`, `mldr`, or `t2ranking` |
| `--output` | Required | Must be absent or empty |
| `--model-cache-dir` | Required | Local tokenizer and optional model cache |
| `--max-tokens` | `384` | Positive chunk token limit |
| `--overlap-tokens` | `64` | Non-negative and below `max-tokens` |
| `--chunking-strategy` | `markdown-structure-v1` | `markdown-structure-v1` or `token-window-v1` |
| `--components` | `bm25` | `bm25` or `bm25,dense` |
| `--sqlite-batch-size` | `500` | Positive source-document and chunk transaction bound |
| `--derived-cache-dir` | None | Optional document derivation SQLite cache |
| `--analyzer` | `mixed-zh-en-v1` | `mixed-zh-en-v1` or `english-v1` |
| `--dense-model-id` | `onnx-community/bge-m3-ONNX` | Used only when Dense is enabled |
| `--dense-model-revision` | `25b9af8e87a38eb120cfe87125383677b9cd309e` | Full immutable revision |
| `--dense-max-tokens` | `512` | Integer 1–8192 |
| `--embedding-batch-size` | `32` | Positive batch size |
| `--vector-cache-dir` | None | Optional content-addressed Dense vector cache; requires Dense |
| `--import-vectors-from` | None | Verified Exact source index used to prefill the vector cache; requires `--vector-cache-dir` |
| `--dense-index` | `auto` | `auto`, `exact`, `hnsw`, or `both` |
| `--exact-scan-max-elements` | `50000000` | Positive threshold used by `auto` |
| `--connectivity` | `16` | Positive HNSW connectivity |
| `--expansion-add` | `128` | Positive HNSW construction expansion |

Dense data type, model file, dimensions, pooling, normalization, and query prefix are fixed by the implementation and recorded in the manifest.

## Other `dsh-knowledge` commands

### `prepare`

```text
dsh-knowledge prepare <dataset> [options]
```

| Option | Default | Constraint and effect |
| --- | --- | --- |
| `<dataset>` | Required | `scifact`, `mldr`, `t2ranking`, or `mlqa-eng-zho` |
| `--data-dir` | Required | Destination for verified dataset files |
| `--model-cache-dir` | Required for SciFact | Populates fixed local tokenizer, Dense, and reranker revisions |
| `--language` | Required for MLDR | `en` or `zh` |
| `--hf-endpoint` | `HF_ENDPOINT` or `https://huggingface.co` | Dataset download endpoint for MLDR, T2Ranking, and MLQA |

### `verify`

| Option | Default | Constraint and effect |
| --- | --- | --- |
| `--index` | Required | Recomputes every payload SHA-256 and validates the complete index |

### `derive`

Builds a smaller ordinal-prefix index from a source that retains Exact vectors without running the encoder.

| Option | Default | Constraint and effect |
| --- | --- | --- |
| `--source-index` | Required | Source index containing `dense.f32le` |
| `--corpus` | Required | Target prefix corpus |
| `--corpus-format` | `t2ranking` | Supported corpus format |
| `--output` | Required | Must be absent or empty |
| `--model-cache-dir` | Required | Loads the source tokenizer locally |
| `--dense-index` | `both` | `exact`, `hnsw`, or `both` |
| `--sqlite-batch-size` | `500` | Positive transaction bound |
| `--derived-cache-dir` | None | Optional document cache |
| `--exact-scan-max-elements` | Source manifest value | Positive recommendation threshold |
| `--connectivity` | Source HNSW value or `16` | Positive HNSW connectivity |
| `--expansion-add` | Source HNSW value or `128` | Positive HNSW construction expansion |

### `slice`

Creates deterministic nested T2Ranking corpora for Exact/HNSW calibration.

| Option | Default | Constraint and effect |
| --- | --- | --- |
| `--collection` | Required | T2Ranking collection TSV |
| `--queries` | Required | Development queries TSV |
| `--qrels` | Required | Development qrels TSV |
| `--bm25-run` | Required | Fixed official BM25 run |
| `--output` | Required | Output root |
| `--model-cache-dir` | Required | Fixed BGE-M3 tokenizer cache |
| `--query-limit` | `100` | Positive query count |
| `--chunk-targets` | `10000,25000,50000,100000` | Unique comma-separated positive integers |

### `evaluate`

| Option | Default | Constraint and effect |
| --- | --- | --- |
| `--index` | Required | Completed index |
| `--queries` | Required | Dataset query file |
| `--qrels` | Required | Dataset relevance judgments |
| `--model-cache-dir` | Required | Local Dense/reranker cache for selected runs |
| `--max-results` | `20` | Positive result limit |
| `--candidate-count` | `50` | Positive recall depth |
| `--reranker-candidate-count` | `20` | Positive reranker prefix depth, capped by candidate count |
| `--adaptive-rerank-min-score-gap-ratio` | `0.15` | Inclusive range 0–1 |
| `--warmup-queries` | `10` | Non-negative warmup count excluded from metrics |
| `--output` | Required | Must be absent or empty |
| `--dataset` | `scifact` | `scifact`, `mldr`, `t2ranking`, or `mlqa` |
| `--query-limit` | All queries | Optional positive sample size; reports remain explicitly labeled |
| `--modes` | `bm25,dense,hybrid` | Comma-separated subset of `auto,bm25,dense,hybrid` |
| `--dense-indexes` | Every Dense payload present | Comma-separated subset of `exact,hnsw` |
| `--rerank` | `off,auto,on` | Comma-separated rerank matrix |
| `--expansion-search` | `1024` | Positive HNSW query expansion |

The command writes `report.json`, `report.md`, and `queries.jsonl`. A failed matrix cell is recorded and causes exit code 2 without producing partial averages for that cell.

## Contextual-prefix experiment commands

These commands are offline experiments and cannot modify production index semantics.

### Shared corpus options

| Option | Default | Constraint and effect |
| --- | --- | --- |
| `--corpus` | Required | Corpus input |
| `--corpus-format` | `generic` | Supported corpus format |
| `--output` | Required | Must be absent or empty |
| `--model-cache-dir` | Required | Local tokenizer cache |
| `--max-tokens` | `384` | Positive chunk limit |
| `--overlap-tokens` | `64` | Non-negative and below `max-tokens` |
| `--chunking-strategy` | `markdown-structure-v1` | Supported chunking strategy |
| `--tokenizer-model-id` | `onnx-community/bge-m3-ONNX` | Recorded tokenizer identity |
| `--tokenizer-revision` | `25b9af8e87a38eb120cfe87125383677b9cd309e` | Full immutable revision |
| `--target` | Required | `dense` or `bm25-and-dense` |
| `--max-candidate-ratio` | Required | Number greater than 0 and at most 1 |
| `--max-prefix-tokens` | Required | Positive integer |
| `--context-window-tokens` | Required | Positive integer |
| `--max-chunks-per-request` | Required | Positive integer |
| `--prompt-version` | Required | Non-empty prompt identity |

### `contextual-plan`

Adds `--max-input-tokens`, `--max-output-tokens`, and `--budget-action`; all are required. Token limits are positive integers and the budget action is `fail` or `deterministic-fallback`.

### `contextual-statistics`

Adds `--diagnostic-sample-limit` with default `20` and `--sample-modulus` with default `1`. The diagnostic limit is non-negative; the modulus is positive. This command never calls a generation model.

### `contextual-generate`

| Option | Default | Constraint and effect |
| --- | --- | --- |
| `--plan` | Required | Reviewed plan artifact |
| `--output` | Required | Must be absent or empty |
| `--cache-dir` | Required | Generation result cache |
| `--model-cache-dir` | Required | Tokenizer cache matching the plan |
| `--base-url` | Required | Explicit OpenAI-compatible endpoint |
| `--api-key-env` | `OPENAI_API_KEY` | Environment-variable name; the key is never persisted |
| `--model-id` | Required | Generator identity |
| `--revision` | Required | Immutable generator revision label |
| `--reasoning-effort` | Required | `none`, `minimal`, `low`, `medium`, or `high` |
| `--max-input-tokens` | Required | Positive cumulative input budget |
| `--max-output-tokens` | Required | Positive cumulative output budget |
| `--max-retries` | `1` | Non-negative integer |
| `--budget-action` | Required | `fail` or `deterministic-fallback` |

<a id="maintenance-workspace-configuration"></a>
## Maintenance workspace configuration

`maintenance.json` rejects unknown fields.

| Field | Required | Default | Constraint and effect |
| --- | --- | --- | --- |
| `formatVersion` | Yes | None | Must equal `1` |
| `corpusPath` | Yes | None | Workspace-relative Generic JSONL source |
| `currentIndexDir` | Yes | None | Workspace-relative current immutable index |
| `cacheRoot` | Yes | None | Workspace-relative rebuildable candidate and report root |
| `modelCacheDir` | No | None | Required to build a candidate because the approved tokenizer is always loaded; also supplies Dense weights when present |
| `derivedCacheDir` | No | None | Reusable document derivation cache |
| `vectorCacheDir` | No | None | Reusable Dense vector cache |
| `coreValidationCasesPath` | Yes | None | Workspace-relative fixed regression JSONL |
| `embeddingBatchSize` | No | `32` | Positive integer |
| `maxReviewRounds` | No | `3` | Integer 1–5 |
| `targetMaxRank` | No | `5` | Integer 1–20; default rank for target and temporal cases |
| `maxRecall10Regression` | No | `0.01` | Inclusive range 0–1 |
| `maxNdcg10Regression` | No | `0.01` | Inclusive range 0–1 |

## `dsh-knowledge-maintenance` options

| Command | Required options | Optional options |
| --- | --- | --- |
| `create` | `--workspace`, `--change`, `--summary`, `--intent`, `--requested-by` | None |
| `status` | `--workspace`, `--change` | None |
| `materialize` | `--workspace`, `--change`, `--round` | None |
| `preflight` | `--workspace`, `--change`, `--round` | None |
| `record-decision` | `--workspace`, `--change`, `--round` | None |
| `build-candidate` | `--workspace`, `--change` | None |
| `compare` | `--workspace`, `--change` | None |
| `apply` | `--workspace`, `--change`, `--confirm`, `--operator` | None |

`--workspace` resolves to an absolute path. `--change` must match `kc-YYYYMMDD-<lowercase-id>`. `--round` is an integer from 1 through 999, although workflow state and `maxReviewRounds` usually impose a smaller bound. `--confirm` must exactly equal `--change`.

## Environment variables

| Variable | Used by | Default behavior |
| --- | --- | --- |
| `HF_ENDPOINT` | `prepare mldr`, `prepare t2ranking`, `prepare mlqa-eng-zho` | Used only when `--hf-endpoint` is omitted; otherwise defaults to `https://huggingface.co` |
| `OPENAI_API_KEY` | `contextual-generate` | Read when `--api-key-env` is omitted; never written to artifacts or errors |

No environment variable overrides runtime provider configuration, index construction parameters, or maintenance thresholds.
