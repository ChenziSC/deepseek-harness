# 接入与配置

[English](configuration.md) | 中文

本文列出本地知识 Provider 及其离线命令允许接入方配置的字段。Loader 路径相对运行时进程工作目录解析；`maintenance.json` 路径相对维护工作区解析，并且不得逃逸工作区。

## 运行时 Provider 配置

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

| 字段 | 类型 | 默认值 | 约束与作用 |
| --- | --- | --- | --- |
| `indexDir` | string | 必填 | 包含一个完整不可变索引的非空目录 |
| `verifyPayloadHashes` | boolean | `false` | 激活时重新计算所有载荷 SHA-256，而不只校验记录大小 |
| `defaultRetrieval` | `auto`、`bm25`、`dense`、`hybrid` | `auto` | 具体值还必须出现在 `allowedRetrieval` 中 |
| `defaultDenseIndex` | `auto`、`exact`、`hnsw` | `auto` | 允许 Dense 时，具体值还必须出现在 `allowedDenseIndexes` 中 |
| `defaultRerank` | `on`、`off` | `off` | `allowedRerank` 为 false 时不能设置为 `on` |
| `allowedRetrieval` | array | `[bm25,dense,hybrid]` | 非空部署策略；允许 Dense 或 Hybrid 时至少允许一种 Dense 索引 |
| `allowedDenseIndexes` | `exact`、`hnsw` 数组 | `[exact,hnsw]` | 只有 `allowedRetrieval` 仅包含 BM25 时才可以为空 |
| `allowedRerank` | boolean | `true` | 控制调用方能否请求 `on` 或 `auto` rerank |
| `candidateCount` | 正整数 | `50` | 召回深度以及允许的最大 `maxResults` |
| `rerankerCandidateCount` | 正整数 | `20` | 解析后不超过 `candidateCount` |
| `adaptiveRerankMinScoreGapRatio` | number | `0.15` | 取值 0–1；`auto` 在头两个候选归一化分差低于该值时 rerank |
| `adjacentChunkCount` | `0` 或 `1` | `1` | 每个命中前后最多附加一个同文档分片 |
| `rrfK` | 正整数 | `60` | Hybrid 倒数排名融合常数 |
| `modelCacheDir` | string | 无 | 允许 Dense/Hybrid 或 `allowedRerank` 为 true 时必填；运行时仅加载本地文件 |
| `denseModelId` | string | `onnx-community/bge-m3-ONNX` | 必须与索引 manifest 一致 |
| `denseModelRevision` | 40 位小写 SHA | `25b9af8e87a38eb120cfe87125383677b9cd309e` | 必须与索引 manifest 一致 |
| `denseDtype` | `q8` | `q8` | 当前实现固定值 |
| `denseModelFile` | `onnx/model_quantized.onnx` | 同左 | 当前实现固定值 |
| `denseDimensions` | 正整数 | `1024` | 必须与索引 manifest 和模型输出一致 |
| `denseQueryPrefix` | string | 空字符串 | 必须与索引 manifest 一致 |
| `hnswExpansionSearch` | 正整数 | `1024` | HNSW 检索的 USearch 查询扩展参数 |
| `denseMaxTokens` | 1–8192 整数 | `512` | Dense 查询和文档输入上限；必须与索引 manifest 一致 |
| `rerankerModelId` | string | `onnx-community/bge-reranker-v2-m3-ONNX` | 本地 cross-encoder 仓库 |
| `rerankerModelRevision` | 40 位小写 SHA | `6f5ff65298512715a1e669753bc754d2bc8f367b` | 不可变 reranker revision |
| `rerankerDtype` | `q8` | `q8` | 当前实现固定值 |
| `rerankerBatchSize` | 正整数 | `8` | 每个推理批次的候选对数量 |
| `rerankerMaxTokens` | 1–512 整数 | `512` | 单个查询与候选文本对的最大 token |

仅 BM25 部署应设置 `allowedRetrieval: [bm25]` 和 `allowedRerank: false`，此时运行时不需要 `modelCacheDir`。

## 查询请求

Consumer 调用 `ctx.knowledge.search` 时可以传入：

| 字段 | 类型 | 默认值 | 约束与作用 |
| --- | --- | --- | --- |
| `query` | string | 必填 | trim 后必须非空 |
| `maxResults` | 正整数 | 必填 | 不得超过 Provider 的 `candidateCount` |
| `strategy.retrieval` | `auto`、`bm25`、`dense`、`hybrid` | Provider 的 `defaultRetrieval` | 具体值必须被部署策略允许 |
| `strategy.denseIndex` | `auto`、`exact`、`hnsw` | Provider 的 `defaultDenseIndex` | 只对 Dense 或 Hybrid 有意义；BM25 不能选择具体 Dense 索引 |
| `strategy.rerank` | `auto`、`on`、`off` | Provider 的 `defaultRerank` | `auto` 使用自适应分差规则 |
| `asOf` | RFC 3339 string | 每次请求只捕获一次当前时间 | 必须包含显式时区，精度最高为毫秒 |

响应包含 `hits` 和解析后的 `strategy`。每个 hit 必含 `documentId`、`chunkId`、`text` 和 `score`，并可包含 `title`、`sectionPath`、`previousText`、`nextText`、`source`、`sourceVersion`、`validFrom`、`validUntil` 和 `supersedes`。Score 只可在单次响应内比较，不应作为事实置信度暴露。

## Generic JSONL 语料

每个非空行是一个对象：

```json
{"id":"policy-v2","title":"示例","text":"非空正文","source":"fixture","sourceVersion":"2","validFrom":"2026-01-01T00:00:00Z","validUntil":"2027-01-01T00:00:00Z","supersedes":"policy-v1"}
```

| 字段 | 必填 | 约束 |
| --- | --- | --- |
| `id` | 是 | 非空，并且在语料中唯一 |
| `text` | 是 | 非空正文 |
| `title` | 否 | string，会进入 BM25 和 Dense 检索文本 |
| `source` | 否 | 不透明展示标签，不假设为 URL 或路径 |
| `sourceVersion` | 否 | 非空、不透明的来源版本 |
| `validFrom` | 否 | 包含显式时区的 RFC 3339 时间，闭区间起点 |
| `validUntil` | 否 | 包含显式时区的 RFC 3339 时间；同时存在时必须晚于 `validFrom`，开区间终点 |
| `supersedes` | 否 | 被直接替代文档的标识，不能等于自身 `id` |

未知字段会被拒绝。`supersedes` 只是元数据，不会隐藏被替代文档；旧文档必须停止检索时，应使用有效期字段或 remove 操作。

## `dsh-knowledge index`

构建一个完整不可变的 BM25 或 BM25 加 Dense 索引。

| 参数 | 默认值 | 约束与作用 |
| --- | --- | --- |
| `--corpus` | 必填 | JSONL 或 gzip JSONL 输入 |
| `--corpus-format` | `generic` | `generic`、`scifact`、`mldr` 或 `t2ranking` |
| `--output` | 必填 | 必须不存在或为空 |
| `--model-cache-dir` | 必填 | 本地 tokenizer 和可选模型缓存 |
| `--max-tokens` | `384` | 正数分片 token 上限 |
| `--overlap-tokens` | `64` | 非负且小于 `max-tokens` |
| `--chunking-strategy` | `markdown-structure-v1` | `markdown-structure-v1` 或 `token-window-v1` |
| `--components` | `bm25` | `bm25` 或 `bm25,dense` |
| `--sqlite-batch-size` | `500` | 正数文档和分片事务上限 |
| `--derived-cache-dir` | 无 | 可选文档派生 SQLite 缓存 |
| `--analyzer` | `mixed-zh-en-v1` | `mixed-zh-en-v1` 或 `english-v1` |
| `--dense-model-id` | `onnx-community/bge-m3-ONNX` | 仅启用 Dense 时使用 |
| `--dense-model-revision` | `25b9af8e87a38eb120cfe87125383677b9cd309e` | 完整不可变 revision |
| `--dense-max-tokens` | `512` | 1–8192 整数 |
| `--embedding-batch-size` | `32` | 正数批大小 |
| `--vector-cache-dir` | 无 | 可选内容寻址 Dense 向量缓存；要求 Dense |
| `--import-vectors-from` | 无 | 用于预填充向量缓存的已校验 Exact 源索引；要求 `--vector-cache-dir` |
| `--dense-index` | `auto` | `auto`、`exact`、`hnsw` 或 `both` |
| `--exact-scan-max-elements` | `50000000` | `auto` 使用的正数阈值 |
| `--connectivity` | `16` | 正数 HNSW connectivity |
| `--expansion-add` | `128` | 正数 HNSW 构建扩展参数 |

Dense 数据类型、模型文件、维度、池化、归一化和查询前缀由实现固定，并记录在 manifest 中。

## 其他 `dsh-knowledge` 命令

### `prepare`

```text
dsh-knowledge prepare <dataset> [options]
```

| 参数 | 默认值 | 约束与作用 |
| --- | --- | --- |
| `<dataset>` | 必填 | `scifact`、`mldr`、`t2ranking` 或 `mlqa-eng-zho` |
| `--data-dir` | 必填 | 已校验数据集文件的目标目录 |
| `--model-cache-dir` | SciFact 必填 | 填充固定 tokenizer、Dense 和 reranker revision |
| `--language` | MLDR 必填 | `en` 或 `zh` |
| `--hf-endpoint` | `HF_ENDPOINT` 或 `https://huggingface.co` | MLDR、T2Ranking 和 MLQA 的下载 endpoint |

### `verify`

| 参数 | 默认值 | 约束与作用 |
| --- | --- | --- |
| `--index` | 必填 | 重新计算所有载荷 SHA-256 并校验完整索引 |

### `derive`

从保留 Exact 向量的源索引构建更小 ordinal 前缀索引，不运行编码器。

| 参数 | 默认值 | 约束与作用 |
| --- | --- | --- |
| `--source-index` | 必填 | 包含 `dense.f32le` 的源索引 |
| `--corpus` | 必填 | 目标前缀语料 |
| `--corpus-format` | `t2ranking` | 支持的语料格式 |
| `--output` | 必填 | 必须不存在或为空 |
| `--model-cache-dir` | 必填 | 从本地加载源 tokenizer |
| `--dense-index` | `both` | `exact`、`hnsw` 或 `both` |
| `--sqlite-batch-size` | `500` | 正数事务上限 |
| `--derived-cache-dir` | 无 | 可选文档缓存 |
| `--exact-scan-max-elements` | 源 manifest 值 | 正数推荐阈值 |
| `--connectivity` | 源 HNSW 值或 `16` | 正数 HNSW connectivity |
| `--expansion-add` | 源 HNSW 值或 `128` | 正数 HNSW 构建扩展参数 |

### `slice`

创建用于 Exact/HNSW 校准的确定性嵌套 T2Ranking 语料。

| 参数 | 默认值 | 约束与作用 |
| --- | --- | --- |
| `--collection` | 必填 | T2Ranking collection TSV |
| `--queries` | 必填 | 开发集 queries TSV |
| `--qrels` | 必填 | 开发集 qrels TSV |
| `--bm25-run` | 必填 | 固定官方 BM25 run |
| `--output` | 必填 | 输出根目录 |
| `--model-cache-dir` | 必填 | 固定 BGE-M3 tokenizer 缓存 |
| `--query-limit` | `100` | 正数查询数量 |
| `--chunk-targets` | `10000,25000,50000,100000` | 逗号分隔、唯一的正整数 |

### `evaluate`

| 参数 | 默认值 | 约束与作用 |
| --- | --- | --- |
| `--index` | 必填 | 完整索引 |
| `--queries` | 必填 | 数据集查询文件 |
| `--qrels` | 必填 | 数据集相关性标注 |
| `--model-cache-dir` | 必填 | 所选运行的本地 Dense/reranker 缓存 |
| `--max-results` | `20` | 正数结果上限 |
| `--candidate-count` | `50` | 正数召回深度 |
| `--reranker-candidate-count` | `20` | 正数 reranker 前缀深度，不超过 candidate count |
| `--adaptive-rerank-min-score-gap-ratio` | `0.15` | 取值 0–1 |
| `--warmup-queries` | `10` | 不计入指标的非负预热数量 |
| `--output` | 必填 | 必须不存在或为空 |
| `--dataset` | `scifact` | `scifact`、`mldr`、`t2ranking` 或 `mlqa` |
| `--query-limit` | 全部查询 | 可选正数样本量；报告会明确标注 |
| `--modes` | `bm25,dense,hybrid` | `auto,bm25,dense,hybrid` 的逗号分隔子集 |
| `--dense-indexes` | 索引包含的全部 Dense 载荷 | `exact,hnsw` 的逗号分隔子集 |
| `--rerank` | `off,auto,on` | 逗号分隔的 rerank 矩阵 |
| `--expansion-search` | `1024` | 正数 HNSW 查询扩展参数 |

命令写入 `report.json`、`report.md` 和 `queries.jsonl`。失败的矩阵项会被记录并导致退出码 2，不会为该项计算部分平均值。

## 上下文前缀实验命令

这些命令只用于离线实验，不能修改生产索引语义。

### 共享语料参数

| 参数 | 默认值 | 约束与作用 |
| --- | --- | --- |
| `--corpus` | 必填 | 语料输入 |
| `--corpus-format` | `generic` | 支持的语料格式 |
| `--output` | 必填 | 必须不存在或为空 |
| `--model-cache-dir` | 必填 | 本地 tokenizer 缓存 |
| `--max-tokens` | `384` | 正数分片上限 |
| `--overlap-tokens` | `64` | 非负且小于 `max-tokens` |
| `--chunking-strategy` | `markdown-structure-v1` | 支持的分块策略 |
| `--tokenizer-model-id` | `onnx-community/bge-m3-ONNX` | 记录的 tokenizer 标识 |
| `--tokenizer-revision` | `25b9af8e87a38eb120cfe87125383677b9cd309e` | 完整不可变 revision |
| `--target` | 必填 | `dense` 或 `bm25-and-dense` |
| `--max-candidate-ratio` | 必填 | 大于 0 且不超过 1 |
| `--max-prefix-tokens` | 必填 | 正整数 |
| `--context-window-tokens` | 必填 | 正整数 |
| `--max-chunks-per-request` | 必填 | 正整数 |
| `--prompt-version` | 必填 | 非空 prompt 标识 |

### `contextual-plan`

额外要求 `--max-input-tokens`、`--max-output-tokens` 和 `--budget-action`。Token 限额为正整数，budget action 为 `fail` 或 `deterministic-fallback`。

### `contextual-statistics`

增加默认值为 `20` 的 `--diagnostic-sample-limit` 和默认值为 `1` 的 `--sample-modulus`。诊断数量非负，modulus 为正数。该命令不会调用生成模型。

### `contextual-generate`

| 参数 | 默认值 | 约束与作用 |
| --- | --- | --- |
| `--plan` | 必填 | 已审核 plan 产物 |
| `--output` | 必填 | 必须不存在或为空 |
| `--cache-dir` | 必填 | 生成结果缓存 |
| `--model-cache-dir` | 必填 | 与 plan 匹配的 tokenizer 缓存 |
| `--base-url` | 必填 | 显式 OpenAI-compatible endpoint |
| `--api-key-env` | `OPENAI_API_KEY` | 环境变量名；密钥不会持久化 |
| `--model-id` | 必填 | 生成模型标识 |
| `--revision` | 必填 | 不可变生成模型 revision 标签 |
| `--reasoning-effort` | 必填 | `none`、`minimal`、`low`、`medium` 或 `high` |
| `--max-input-tokens` | 必填 | 正数累计输入预算 |
| `--max-output-tokens` | 必填 | 正数累计输出预算 |
| `--max-retries` | `1` | 非负整数 |
| `--budget-action` | 必填 | `fail` 或 `deterministic-fallback` |

<a id="maintenance-workspace-configuration"></a>
## 维护工作区配置

`maintenance.json` 拒绝未知字段。

| 字段 | 必填 | 默认值 | 约束与作用 |
| --- | --- | --- | --- |
| `formatVersion` | 是 | 无 | 必须等于 `1` |
| `corpusPath` | 是 | 无 | 工作区内的 Generic JSONL 真源 |
| `currentIndexDir` | 是 | 无 | 工作区内的当前不可变索引 |
| `cacheRoot` | 是 | 无 | 工作区内可重建候选和报告根目录 |
| `modelCacheDir` | 否 | 无 | 候选构建始终加载已批准 tokenizer，因此实际构建时必需；索引包含 Dense 时也提供其权重 |
| `derivedCacheDir` | 否 | 无 | 可复用文档派生缓存 |
| `vectorCacheDir` | 否 | 无 | 可复用 Dense 向量缓存 |
| `coreValidationCasesPath` | 是 | 无 | 工作区内固定回归 JSONL |
| `embeddingBatchSize` | 否 | `32` | 正整数 |
| `maxReviewRounds` | 否 | `3` | 1–5 整数 |
| `targetMaxRank` | 否 | `5` | 1–20 整数；target 和 temporal 用例的默认排名 |
| `maxRecall10Regression` | 否 | `0.01` | 取值 0–1 |
| `maxNdcg10Regression` | 否 | `0.01` | 取值 0–1 |

## `dsh-knowledge-maintenance` 参数

| 命令 | 必填参数 | 可选参数 |
| --- | --- | --- |
| `create` | `--workspace`、`--change`、`--summary`、`--intent`、`--requested-by` | 无 |
| `status` | `--workspace`、`--change` | 无 |
| `materialize` | `--workspace`、`--change`、`--round` | 无 |
| `preflight` | `--workspace`、`--change`、`--round` | 无 |
| `record-decision` | `--workspace`、`--change`、`--round` | 无 |
| `build-candidate` | `--workspace`、`--change` | 无 |
| `compare` | `--workspace`、`--change` | 无 |
| `apply` | `--workspace`、`--change`、`--confirm`、`--operator` | 无 |

`--workspace` 会解析为绝对路径。`--change` 必须匹配 `kc-YYYYMMDD-<lowercase-id>`。`--round` 是 1–999 的整数，但工作流状态和 `maxReviewRounds` 通常施加更小限制。`--confirm` 必须与 `--change` 完全相同。

## 环境变量

| 变量 | 使用位置 | 默认行为 |
| --- | --- | --- |
| `HF_ENDPOINT` | `prepare mldr`、`prepare t2ranking`、`prepare mlqa-eng-zho` | 未提供 `--hf-endpoint` 时使用；仍未配置则使用 `https://huggingface.co` |
| `OPENAI_API_KEY` | `contextual-generate` | 未提供 `--api-key-env` 时读取；不会写入产物或错误信息 |

没有环境变量可以覆盖运行时 Provider 配置、索引构建参数或维护阈值。
