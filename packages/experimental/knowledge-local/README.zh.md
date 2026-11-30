---
description: "基于 SQLite FTS5、BGE-M3 ONNX 与 USearch HNSW 的实验性 ctx.knowledge 本地索引提供方。"
kind: "package-reference"
---

# @deepseek-ai/dsh-knowledge-local

[English](README.md) | 中文

## 概述

[`ctx.knowledge`](../knowledge/README.zh.md) 的实验性本地索引提供方。它将 Generic JSONL 语料构建为经过校验的不可变索引，并基于 Node.js 内置 SQLite FTS5、固定版本 ONNX 模型和 USearch HNSW 在本地提供 BM25、Dense、Hybrid 及可选跨编码器重排检索，无需远程向量数据库。

## 目录

- [快速开始](#quick-start)
- [运行时行为](#runtime-behavior)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

<a id="quick-start"></a>
## 快速开始

### 1. 准备本地模型

提供方在建库和运行时检索阶段都不会自动下载缺失模型。构建索引或启用 Dense/重排检索前，请先显式填充本地模型缓存：

```sh
dsh-knowledge prepare-models \
  --model-cache-dir ./model-cache \
  --include-reranker
```

仅需 BM25 建库时可传入 `--tokenizer-only`（确定性分片仍需要缓存的分词器）。Dense 与重排器的 q8 权重各自均大于 500 MiB。

### 2. 创建 Generic JSONL 语料

每个非空行为一个 JSON 对象，必填字段为 `id` 与 `text`，可选字段为 `title`、`source`、`sourceVersion`、`validFrom`、`validUntil`（带明确时区的 RFC 3339 时间戳）和 `supersedes`：

```json
{"id":"policy-v1","title":"Refund policy","text":"Refund requests are accepted within 30 days.","source":"handbook","sourceVersion":"1"}
{"id":"support-v1","title":"Support hours","text":"Support is available from 09:00 to 18:00 UTC.","source":"handbook","sourceVersion":"1"}
```

### 3. 构建并校验索引

```sh
dsh-knowledge index \
  --corpus ./corpus.jsonl \
  --output ./index \
  --model-cache-dir ./model-cache \
  --components bm25 \
  --analyzer mixed-zh-en-v1 \
  --derived-cache-dir ./document-cache

dsh-knowledge verify --index ./index
```

传入 `--components bm25,dense`（及可选 `--vector-cache-dir`）可构建 Dense 向量。`--dense-index auto` 在 `chunkCount × dimensions` 不超过 `50,000,000` 时保留 Exact 向量，否则保留 HNSW（`dense.usearch`）。输出目录必须不存在或为空，`manifest.json` 会在所有载荷完成后最后落盘。

### 4. 挂载提供方

纯 BM25 部署无需运行时模型缓存：

```yaml
- id: knowledge-local
  name: '@deepseek-ai/dsh-knowledge-local'
  config:
    indexDir: ./index
    defaultRetrieval: bm25
    allowedRetrieval: [bm25]
    allowedRerank: false
    candidateCount: 10
```

检索模式（`defaultRetrieval`：`auto` | `bm25` | `dense` | `hybrid`）、Dense 索引选择（`defaultDenseIndex`：`auto` | `exact` | `hnsw`）以及重排序模式（`defaultRerank`：`auto` | `on` | `off`，受 `adaptiveRerankMinScoreGapRatio` 控制）均由部署配置拥有。`defaultRetrieval: auto` 会在 `allowedRetrieval` 范围内把 URL、路径、代码标识、十六进制和长数字类查询路由到 BM25，其余查询路由到 Dense。

<a id="runtime-behavior"></a>
## 运行时行为

运行时以只读模式打开 `knowledge.sqlite`，按流式顺序校验 schema 与文档元数据；配置 `verifyPayloadHashes: true` 时会重算全部载荷的 SHA-256。Exact 向量和 HNSW 图按需延迟加载。当索引中没有任何文档声明 `validFrom` 或 `validUntil` 时，查询会跳过有效期过滤；存在时间边界时，BM25 在 SQL 内过滤，HNSW 按候选项按需校验，Exact 使用预编译语句构建有效掩码。相邻同文档分片扩展（`adjacentChunkCount: 1`）仅在 token 区间真实重叠时裁剪重叠文本。插件卸载时会中止在途查询、等待活跃模型推理结束、释放 ONNX 会话并关闭 SQLite。

<a id="model-experience"></a>
## 模型体验

通过知识消费方间接影响模型：消费方暴露排序后的标题、章节路径、来源标签、来源版本、有效期、替代关系、命中分片与相邻上下文，同时将提供方分数、检索算法标签、模型路径、缓存路径和调参细节留在模型可见结果之外。

#### KV Cache 影响

本提供方不会直接影响提示词缓存。稳定工具说明由消费方负责，检索证据追加在可复用请求前缀之后。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

- 模型准备是显式且仅限本地的；缺失权重时会直接报错，不会在运行时联网下载。
- BGE-M3 和跨编码器重排器各自需要超过 500 MiB 存储空间，CPU 上重排会带来明显延迟。
- 索引不可变；文档派生缓存和向量缓存用于跳过重复计算，但每次新构建仍会完整生成 SQLite、Exact 顺序和 HNSW 图。
- `mixed-zh-en-v1` 是确定性无词典分析器：它索引拉丁词、数字、下划线以及汉字单字与双字，不包含词干还原、同义词或中文分词，且会忽略非拉丁/非汉字脚本。
- 自动路由与自适应重排序是确定性启发式规则，而非学习策略。
- 单个提供方实例只服务一个不可变索引；多租户权限与多知识库路由不在本包范围内。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者细节——点击展开</summary>

`tests/` 覆盖索引构建、文档/向量缓存、SQLite 有效期过滤、相邻分片重叠处理、ONNX/重排器适配、静默卸载以及 `dsh-knowledge` CLI（`prepare-models`、`index`、`verify`）。

</details>
