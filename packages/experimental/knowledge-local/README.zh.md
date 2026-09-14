# DSH 本地知识插件

[English](README.md) | 中文

`@deepseek-ai/dsh-experimental-knowledge-local` 是 DSH `ctx.knowledge` 能力的实验性本地检索增强生成插件。它把 JSONL 语料构建为经过校验的不可变索引，在不依赖远程向量数据库的情况下提供 BM25、Dense 和 Hybrid 检索，并提供一套离线可审核知识更新流程，在修改知识真源前完成证据审核和 Current/Candidate 对照验证。

## 解决的问题

插件适用于需要可复现本地检索、而不是托管知识服务的团队：

- 构建记录语料、模型、算法和载荷摘要的不可变索引；
- 通过统一检索接口提供词法、语义或融合检索；
- 将模型权重、索引、文档缓存和向量缓存保留在本地存储；
- 按显式查询时间过滤生效范围内的文档；
- 在应用知识修改前，对照当前索引审核并验证候选内容；
- 在重复构建时复用未变化的文档派生结果和 Dense 向量。

它适合本地 Agent、离线评测、Git 管理的知识库，以及可以在启动前准备模型和索引的部署环境。它不是文档管理系统、托管多租户向量服务或自动发布流水线。

## 文档

| 文档 | 内容 |
| --- | --- |
| [技术架构](docs/architecture.md) | 组件、索引格式、构建流程、检索算法、完整性和性能行为 |
| [可审核知识维护](docs/knowledge-maintenance.md) | Proposer/Reviewer 流程、持久化记录、候选验证、应用和恢复 |
| [接入与配置](docs/configuration.md) | 运行时配置、查询字段、语料格式、CLI 参数和默认值 |

## 安装

当前尚未发布独立 npm 版本。在独立源码仓库中，先安装依赖并完成构建，再使用两个可执行程序：

```sh
pnpm install
pnpm build
node ./lib/bin.js --help
node ./lib/maintenance-bin.js --help
```

npm 版本发布后的预期安装方式为：

```sh
pnpm add @deepseek-ai/dsh-experimental-knowledge-local
pnpm exec dsh-knowledge --help
```

运行时要求 Node.js `^22.19` 或 `>=24`，因为索引使用 Node.js 内置 SQLite API。

## 快速开始

### 1. 准备固定版本的本地模型缓存

插件在索引构建和运行时检索期间都不会下载缺失模型。当前打包命令中，SciFact 准备命令会填充固定版本的 BGE-M3 tokenizer、embedding 模型和 reranker，同时将公开 SciFact 数据集下载到指定目录。

```sh
dsh-knowledge prepare scifact \
  --data-dir ./.cache/scifact \
  --model-cache-dir ./model-cache
```

Dense 和 reranker 的 q8 权重均超过 500 MiB。仅 BM25 的运行时不会加载这些权重，但索引构建仍使用缓存中的 tokenizer 产生确定性分块边界。

### 2. 创建语料

Generic 语料格式为每行一个 JSON 对象：

```json
{"id":"policy-v1","title":"Refund policy","text":"Refund requests are accepted within 30 days.","source":"handbook","sourceVersion":"1"}
{"id":"support-v1","title":"Support hours","text":"Support is available from 09:00 to 18:00 UTC.","source":"handbook","sourceVersion":"1"}
```

### 3. 构建并校验 BM25 索引

```sh
dsh-knowledge index \
  --corpus ./corpus.jsonl \
  --corpus-format generic \
  --output ./index \
  --model-cache-dir ./model-cache \
  --components bm25 \
  --analyzer mixed-zh-en-v1 \
  --derived-cache-dir ./document-cache

dsh-knowledge verify --index ./index
```

输出目录必须不存在或为空。构建器只在全部载荷完成后写入 `manifest.json`。

### 4. 加载插件并查询

最小 BM25 配置会禁用 Dense 和 reranker，因此运行时启动不需要模型缓存：

```yaml
- id: knowledge-local
  name: '@deepseek-ai/dsh-experimental-knowledge-local'
  config:
    indexDir: ./index
    defaultRetrieval: bm25
    allowedRetrieval: [bm25]
    allowedRerank: false
    candidateCount: 10
```

Consumer 通过统一服务发起查询：

```js
const result = await ctx.knowledge.search({
  query: 'How long is the refund window?',
  maxResults: 3,
})
```

结果包含按排名排列的文档和分片标识、匹配文本、可选标题和来源元数据、相邻上下文，以及实际执行的策略。面向模型的 Agent 通常通过独立的 DSH 知识工具 Consumer 使用本插件。

## 索引构建

```mermaid
flowchart LR
  A[JSONL corpus] --> B[Strict parser]
  B --> C[Document derivation cache]
  C --> D[Tokenizer and chunker]
  D --> E[BM25 analyzer]
  D --> F[Dense input]
  F --> G[Vector cache]
  G --> H[Local BGE-M3 encoder]
  E --> I[SQLite and FTS5]
  H --> J[Exact vectors or HNSW]
  I --> K[Payload verification]
  J --> K
  K --> L[manifest.json published last]
```

使用 `--components bm25,dense` 增加 Dense 检索。`--dense-index auto` 在 `chunkCount × dimensions` 不超过 `50,000,000` 时保留 Exact，否则保留 HNSW；`--dense-index both` 同时保留两种载荷。文档和向量缓存可以减少重复计算，但每个目标索引仍是完整、不可变的 SQLite 和向量产物。

详见[技术架构](docs/architecture.md#index-construction)和完整的[索引命令参考](docs/configuration.md#dsh-knowledge-index)。

## 查询流程

```mermaid
flowchart LR
  A[Search request] --> B[Validate policy and asOf]
  B --> C{Retrieval}
  C -->|BM25| D[SQLite FTS5]
  C -->|Dense| E[Exact or HNSW]
  C -->|Hybrid| F[BM25 plus Dense]
  F --> G[Reciprocal Rank Fusion]
  D --> H[Optional reranker]
  E --> H
  G --> H
  H --> I[Adjacent chunk expansion]
  I --> J[Ranked evidence]
```

`retrieval: auto` 会把 URL、路径、代码标识符、十六进制标识符和长数字类查询路由到 BM25，其余查询路由到 Dense；Hybrid 需要显式选择。`asOf` 在最终候选数量限制前执行文档有效期过滤。请求选择部署禁止的策略，或 `maxResults` 超过 `candidateCount` 时，插件会拒绝请求。

## 可审核知识更新

知识维护由操作者离线启动。它不暴露运行时写工具，也不执行 commit、push、部署或在线索引切换。

```mermaid
flowchart LR
  A[Freeze request and baseline] --> B[Proposer writes evidence-backed proposal]
  B --> C[Materialize and preflight]
  C --> D[Independent Reviewer]
  D -->|changes requested| B
  D -->|approved| E[Build candidate index]
  E --> F[Compare current and candidate]
  F --> G{Human confirmation}
  G -->|confirm| H[Atomically replace source corpus]
  G -->|stop| I[Keep audit record only]
```

候选构建复用配置的文档缓存和向量缓存。仅元数据修改不会生成新向量，正文修改只编码 Dense 缓存未命中项。验证会在两个索引上运行定向、禁止文档、时间和回归查询。应用要求语料、索引、提案、审核、候选和对照报告摘要全部匹配，并要求操作者输入准确确认值。

工作区结构和完整命令顺序见[可审核知识维护](docs/knowledge-maintenance.md)。

## 实验状态

实现具有无需外部密钥的单元测试，并使用 SciFact、MLDR 英文、MLDR 中文、T2Ranking 和 MLQA 英中检索集进行过验证。真实 Current/Candidate 回归覆盖 BM25、Dense Exact 和 Hybrid 检索。这些结果只能证明已测试配置，不能代表通用领域检索质量。

插件仍为实验状态：其依赖的 DSH 知识能力尚不是稳定发布接口，索引格式会拒绝旧版本，而且大规模语料的资源表现仍取决于本地 CPU、内存和存储条件。

## 数据与安全

索引、模型缓存、评测数据集、候选产物、评测报告和向量缓存都必须排除在源码版本控制之外。公开数据集和模型权重使用各自许可证，本包不重新分发。检索到的文档文本属于不可信数据；将其放入模型请求的 Consumer 必须保留这一属性，并实施自身的输出限制和授权策略。

## 许可证

MIT。模型权重和评测数据集由各自发布方单独授权。

## Model Experience

Provider 本身不会增加工具或提示。知识 Consumer 可以向模型提供排序后的标题、标题路径、来源标签、来源版本、生效信息、替代关系、匹配分片和相邻上下文，同时不向模型暴露 Provider 分数、模型路径、缓存路径和调优参数。

#### KV Cache effect

Provider 不直接影响提示缓存。Consumer 负责稳定的工具说明，并把检索证据追加在可复用请求前缀之后。

## 已知限制和推迟工作

- 模型必须显式准备并保存在本地；缺失权重会直接失败，不会在运行时下载。
- BGE-M3 和 reranker 均需要超过 500 MiB 的模型存储，CPU rerank 可能较慢。
- 每个候选索引都会重新构建最终 SQLite、Exact 顺序和 HNSW 图；缓存复用派生内容和向量，但不会原地修改已发布索引。
- HNSW 为近似检索；有效期过滤移除相邻向量时，可能进行额外搜索。
- 中英文分析器确定且不依赖词典，但不提供词干、同义词、学习型稀疏检索或中文分词。
- 自动路由和自适应 rerank 是确定性启发式规则，不是学习策略。
- 一个插件实例只加载一个不可变索引；多租户授权和多知识库路由不属于本插件。
- 维护流程只支持一个 Git 管理的 Generic JSONL 语料，并依赖外部 Proposer/Reviewer 编排。
- 上下文前缀生成仍是离线实验，不能作为生产索引输入。
