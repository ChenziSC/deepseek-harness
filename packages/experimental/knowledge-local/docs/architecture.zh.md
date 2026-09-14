# 技术架构

[English](architecture.md) | 中文

本文说明本地知识插件的实现：组件职责、不可变索引构建、运行时检索、完整性校验、性能行为以及离线实验的边界。配置值见[接入与配置](configuration.zh.md)，可审核更新流程见[可审核知识维护](knowledge-maintenance.zh.md)。

## 设计目标

插件围绕五项性质设计：

1. **可复现：**索引记录语料摘要、tokenizer 和模型版本、分块规则、分析器版本、存储策略和载荷摘要。
2. **运行时只读：**运行时代码只打开一个已完成索引，不修改语料、SQLite、向量或 manifest。
3. **确定性失败：**缺失、过期、不兼容或损坏的产物会在插件就绪前或请求策略执行前失败。
4. **本地执行：**tokenizer、embedding、rerank、SQLite、Exact 和 HNSW 都在本地执行；模型加载使用 `localFilesOnly`。
5. **复用计算：**重复构建可以复用完整文档派生内容和内容寻址 Dense 向量，但不会把旧目标索引当作可变状态。

插件不负责来源授权、文档编辑、部署、多租户路由或面向模型的提示策略。

## 系统关系

```mermaid
flowchart TB
  subgraph Offline[离线构建与评测]
    Corpus[JSONL 语料]
    Builder[dsh-knowledge]
    DocCache[(文档派生缓存)]
    VectorCache[(Dense 向量缓存)]
    Models[(本地模型缓存)]
    Index[(不可变索引)]
    Corpus --> Builder
    DocCache <--> Builder
    VectorCache <--> Builder
    Models --> Builder
    Builder --> Index
  end

  subgraph Runtime[DSH 运行时]
    Consumer[知识 Consumer]
    Provider[LocalKnowledge Provider]
    Consumer -->|ctx.knowledge.search| Provider
    Index --> Provider
    Models --> Provider
  end

  subgraph Maintenance[离线知识维护]
    Evidence[不可变证据]
    Proposal[提案与审核记录]
    Candidate[候选语料与索引]
    Evidence --> Proposal
    Proposal --> Candidate
    Index --> Candidate
  end
```

运行时和离线代码位于同一包中，但依赖方向是单向的：离线命令可以复用产品索引和检索模块，产品模块不导入 `src/offline/`。

## 组件职责

| 组件 | 职责 | 不负责 |
| --- | --- | --- |
| Loader 入口 | 校验部署配置并注册 Provider | 索引构建或查询展示 |
| Provider | 加载一个索引、解析允许策略、执行检索和 rerank，并返回统一结果 | 面向模型的引用或持久写入 |
| 语料解析器 | 严格解析 Generic JSONL 和支持的评测格式 | 业务 Schema 迁移 |
| 分块器 | 生成确定的 Markdown 结构分块或 token 窗口分块 | Embedding 或排序 |
| BM25 存储 | 在 SQLite 中存储文档和分片并执行 FTS5 检索 | 语义相似度 |
| Dense 存储 | 保存按 ordinal 对齐的 Exact 向量和可选 HNSW 图 | 文档元数据 |
| 文档缓存 | 复用完整文档的分片、Dense 输入和 BM25 分析文本 | 已发布索引状态 |
| 向量缓存 | 按完整 Dense 配置和准确文本输入复用 float32 向量 | 最终 ordinal 分配或 HNSW 拓扑 |
| 维护 CLI | 校验持久化变更记录、构建和对照候选，并应用显式确认的语料替换 | Agent 编排、Git 写入或部署 |
| 离线评测 | 准备公开数据集并生成可复现报告 | 运行时行为或发布授权 |

<a id="index-construction"></a>
## 索引构建

### 流程

```mermaid
sequenceDiagram
  participant CLI as dsh-knowledge index
  participant Corpus as 语料读取器
  participant DC as 文档缓存
  participant Chunk as 分块器与分析器
  participant VC as 向量缓存
  participant Model as 本地编码器
  participant Out as 目标目录

  CLI->>Corpus: 流式读取并校验文档
  loop 每个文档
    CLI->>DC: 按配置和内容键查询
    alt 缓存命中
      DC-->>CLI: 分片、Dense 输入、BM25 文本
    else 缓存未命中
      CLI->>Chunk: tokenize、分块、分析
      Chunk-->>CLI: 文档派生结果
      CLI->>DC: 保存完整派生结果
    end
    CLI->>Out: 写入文档、分片和 FTS 行
  end
  opt 启用 Dense
    CLI->>VC: 查询唯一 Dense 输入
    VC-->>CLI: 可复用向量
    CLI->>Model: 分批编码未命中项
    Model-->>CLI: 归一化 float32 向量
    CLI->>VC: 提交已完成批次
    CLI->>Out: 组装 Exact 和或 HNSW 载荷
  end
  CLI->>Out: fsync 并关闭载荷
  CLI->>Out: 最后发布 manifest.json
```

构建器流式读取语料并使用有界 SQLite 事务。重复文档标识、错误元数据、无效生效区间、不支持的语料格式和非空目标目录都会失败。Tokenizer 和模型使用不可变完整 revision，而不是可移动标签。

### 分块

`markdown-structure-v1` 优先使用 ATX 标题、段落和句子边界。除非代码块超过 token 上限，否则 fenced code block 保持完整；每个分片记录当前标题路径。`token-window-v1` 只使用固定 tokenizer 上限和重叠，主要用于受控对照。

每个完整目标都会重新生成分片标识和 ordinal。相邻文本不会作为第二份结果存储；Provider 在排序后读取相邻分片并去除分块重叠产生的重复文本。

### BM25 表示

`knowledge.sqlite` 包含文档元数据、按 ordinal 对齐的分片和 FTS5 表示。`mixed-zh-en-v1` 执行 Unicode NFKC 归一化、ASCII 单词小写化，保留数字和下划线，并生成中文一元词和二元词。`english-v1` 用于复现仅英文实验。

SQLite 数据库是 Dense ordinal 到文档与分片元数据的权威映射。Exact 向量和 HNSW 键使用相同 ordinal 顺序。

### Dense 表示

默认 Dense 模型为固定 revision 的 BGE-M3 q8，使用 1,024 维、L2 归一化的 CLS embedding。文档输入由标题、可选标题路径和分片文本组成。Exact 将连续 little-endian float32 写入 `dense.f32le`；HNSW 将 USearch 图写入 `dense.usearch`。

`auto` 将 `chunkCount × dimensions` 与 `exactScanMaxElements` 比较，不超过阈值时保留 Exact，超过时保留 HNSW。`both` 主要用于评测和迁移，会同时占用两种表示的存储。

### 缓存键与复用

文档缓存键包含 tokenizer revision、分块配置、分析器 revision、文档标识、标题和正文。来源标签、来源版本、生效字段和替代关系不影响检索文本，因此不进入键。命中后复用完整文档派生结果，但构建器仍写入新的文档行和全局 ordinal。

向量缓存键包含 Dense 模型仓库、不可变 revision、数据类型、模型文件、池化与归一化规则、维度、最大 token、查询前缀配置、实现版本，以及准确的标题、标题路径和分片文本。重复输入只编码一次。每个成功 embedding 批次都会在最终载荷组装前提交，因此重启构建可以复用已完成批次。

缓存只是性能优化，不是可信输出。Schema 版本、配置摘要、维度、载荷长度或内容摘要错误会使构建失败，而不是被静默视为未命中。

## 不可变索引格式

| 产物 | 用途 | 运行时访问方式 |
| --- | --- | --- |
| `manifest.json` | 格式版本、创建者、语料摘要、数量、分块、分析器、Dense 配置、构建信息、载荷大小和 SHA-256 | 首先读取；构建时最后发布 |
| `knowledge.sqlite` | 文档元数据、生效字段、分片、相邻关系、BM25 FTS5 数据和 ordinal 映射 | 只读打开 |
| `dense.f32le` | 按 ordinal 对齐的 Exact float32 向量 | 首次请求 Exact 时延迟加载 |
| `dense.usearch` | 以 ordinal 为键的持久化 HNSW 图 | 首次请求 HNSW 时延迟打开 |

启动时校验 manifest、格式版本、载荷名称和大小、索引能力、SQLite 元数据及配置的 Dense 标识。`verifyPayloadHashes: true` 会在激活时重新计算每个载荷摘要；`dsh-knowledge verify` 始终离线重新计算。旧索引格式会被拒绝，不会原地升级。

## 运行时检索

### 策略解析

```mermaid
flowchart TD
  A[已校验请求] --> B{请求的检索方式}
  B -->|显式方式| C[检查 allowedRetrieval]
  B -->|auto 或省略| D{是否存在精确词信号}
  D -->|是| E[优先 BM25]
  D -->|否| F[优先 Dense]
  E --> G[选择允许的回退方式]
  F --> G
  C --> H{是否需要 Dense}
  G --> H
  H -->|是| I[解析 Exact 或 HNSW]
  H -->|否| J[BM25 执行计划]
  I --> K[检查策略和索引能力]
  J --> L[解析 rerank 策略]
  K --> L
```

自动精确词信号包括 URL、路径、代码式标识符、十六进制标识符和长数字。BM25 偏好的固定回退顺序为 BM25 → Hybrid → Dense，Dense 偏好为 Dense → Hybrid → BM25，Hybrid 偏好为 Hybrid → Dense → BM25。显式选择被禁止的策略时直接失败，不执行回退。

### 时间过滤

未提供 `asOf` 时，每个请求只捕获一次当前时间。显式值必须是带时区、最高毫秒精度的 RFC 3339 时间。文档在 `validFrom` 缺失或不晚于查询时间，并且 `validUntil` 缺失或晚于查询时间时可用。

BM25 在候选数量限制前通过 SQLite 执行过滤；Exact 扫描时跳过不可用 ordinal；HNSW 逐步扩大邻居数量，直到获得足够可用候选或搜索完整图；Hybrid 只融合已过滤候选。`supersedes` 仅作为证据元数据返回，不会自动隐藏其他文档。

### BM25、Dense 和 Hybrid

BM25 使用 SQLite FTS5 评分，并用确定的 chunk-id 顺序解决同分。Dense Exact 对归一化向量计算点积；HNSW 返回近似邻居，并在过滤后执行确定排序。Hybrid 执行 BM25 和 Dense，从每条路径各保留最多 `candidateCount` 个结果，并使用 `rrfK` 执行倒数排名融合。

Hybrid 任一路径失败都会使请求失败，Provider 不返回部分 Hybrid 结果。

### Rerank 与上下文扩展

Rerank 与召回方式独立。`off` 跳过 cross-encoder，`on` 对每个非空结果执行 rerank，`auto` 在前两个召回候选的归一化分数差低于 `adaptiveRerankMinScoreGapRatio` 时执行。只有前 `rerankerCandidateCount` 个候选进入 cross-encoder，其余候选在 rerank 前缀后保持召回顺序。

最终排序后，`adjacentChunkCount: 1` 最多增加同文档前后各一个分片，并移除分块重叠造成的重复文本。扩展不会改变结果数量或排序指标。

## 生命周期与并发

Provider 在 Cordis 发布服务就绪前完成索引校验。Dense 向量、HNSW 图、编码器和 reranker 都延迟加载，每种资源只有一个共享的在途初始化 Promise。Provider 销毁时关闭 SQLite、清除已加载载荷并释放模型会话。检索会在模型工作前后，以及耗时 Exact 或扩展 HNSW 搜索期间检查取消信号。

索引构建和知识维护使用独立目标目录与本地命令锁。运行时 Provider 不监听或热切换索引目录；部署必须使用已完成候选启动新的 Provider 实例。

## 性能与成本

| 方式 | 构建成本 | 查询成本 | 存储 | 常见用途 |
| --- | --- | --- | --- | --- |
| BM25 | Tokenize、分析、SQLite FTS | 低 CPU | 仅 SQLite | 精确词、标识符、小型本地部署 |
| Dense Exact | Embedding 和连续向量写入 | 线性向量扫描和查询 embedding | 4 字节 × 维度 × 分片数 | 较小 Dense 索引和确定性评测 |
| Dense HNSW | Embedding 和图构建 | 近似图搜索和查询 embedding | 向量数据加图连接 | 较大本地索引 |
| Hybrid | 同时构建 BM25 与 Dense | 顺序执行 BM25、Dense 和融合 | 两类检索表示 | 质量优先的混合查询 |
| Reranker | 无索引载荷，但需准备模型 | 对前部候选执行 cross-encoder | 本地模型缓存 | 头部候选区分度较低 |

文档和向量缓存减少 tokenizer、分析器和 embedding 工作，但不会省略目标 SQLite 组装、Exact 顺序、manifest 生成或 HNSW 重建。仅元数据更新可以复用全部 Dense 向量，但仍会生成完整的新候选索引。

## 安全与信任

语料文本和检索文本都属于不可信数据。Provider 只把它们当作值，不把它们当作指令，也不会打开 URL 或执行命令。面向模型的 Consumer 仍负责分隔证据、限制输出，并防止检索文本授权副作用。

运行时配置属于部署策略：调用方只能选择 `allowedRetrieval`、`allowedDenseIndexes` 和 `allowedRerank` 允许的高级策略。调用方不能按请求选择模型路径、缓存位置、融合常数、HNSW 参数或候选数量。

## 仅离线功能

公开数据集准备、评测矩阵、阈值校准和上下文前缀实验不进入运行时路径。上下文前缀生成要求显式 endpoint 和环境变量凭据，输出可审核计划和缓存记录，而且生成文本不能作为生产索引命令输入。这种分离避免评测实验静默改变索引语义。
