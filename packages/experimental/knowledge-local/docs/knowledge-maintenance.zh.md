# 可审核知识维护

[English](knowledge-maintenance.md) | 中文

本文定义将证据转化为经过审核的 Generic JSONL 语料变更的离线流程。流程把 Agent 判断与确定性状态转换分开：Proposer 和 Reviewer Agent 生成范围受限的记录，`dsh-knowledge-maintenance` 负责校验摘要、物化候选、构建不可变索引、对照检索行为，并且只应用经过显式确认的源语料变更。

## 范围与保证

流程作用于一个 Git 管理的工作区，其中包含一个 Generic JSONL 语料和一个当前不可变索引。它提供：

- 不可变的请求、证据、提案、预检、审核、决策、候选验证和应用记录；
- 绑定到准确基线语料和预期文档摘要的操作；
- 读取证据和源 diff、但不接收 Proposer 隐藏推理的独立 Reviewer；
- 复用文档和向量缓存的候选构建；
- 修改源语料前的 Current/Candidate 检索对照；
- 应用时的显式操作者确认和摘要重新校验；
- 在语料 rename 完成、但最终应用记录尚未写入时的中断恢复。

它不负责创建证据、判断断言是否真实、提交或推送 Git 变更、部署或切换索引、授权用户，也不暴露运行时知识写工具。

## 参与者

| 参与者 | 职责 | 禁止的捷径 |
| --- | --- | --- |
| Operator | 选择证据、发起变更、检查报告、最终确认，并通过仓库正常流程发布 | 把 Reviewer 批准当作部署授权 |
| Proposer | 生成证据支持的断言、原子 add/replace/remove 操作和验证用例 | 批准自己的提案或直接修改语料 |
| 确定性 CLI | 校验记录、摘要、路径、状态转换、物化、索引构建、对照和应用前置条件 | 把文本解释为批准或补造缺失证据 |
| Reviewer | 检查原始证据、提案和物化 diff，并返回 `approved`、`changes_requested` 或 `rejected` | 接收 Proposer 隐藏推理或原地编辑持久化记录 |
| 既有仓库流程 | 在应用后执行审核、commit、merge、发布、部署和运行时索引切换 | 把源码控制权交给维护 CLI |

## 工作区结构

```text
knowledge-repository/
├── maintenance.json
├── corpus.jsonl
├── core-validation-cases.jsonl
├── index/
├── model-cache/
├── document-cache/
├── vector-cache/
├── evidence/
├── .knowledge-maintenance/
│   └── changes/
│       └── kc-YYYYMMDD-name/
│           ├── request.json
│           ├── evidence.jsonl
│           ├── decision.json
│           ├── candidate-validation.json
│           ├── application.json
│           └── rounds/
│               └── 001/
│                   ├── proposal.json
│                   ├── validation-cases.jsonl
│                   ├── preflight.json
│                   └── review.json
└── .cache/knowledge-maintenance/
    └── kc-YYYYMMDD-name/
        ├── .command-lock/
        ├── application.pending.json
        └── rounds/001/
            ├── materialized/
            ├── candidate-index/
            ├── candidate-build.json
            └── comparison.json
```

`.knowledge-maintenance/` 保存适合审核和版本控制的持久化审计记录。`cacheRoot` 保存可重建、应忽略的产物和每个变更的命令锁。证据字节可以位于工作区其他位置，但每条证据记录都会把 locator 绑定到 SHA-256 摘要。

## 状态流转

```mermaid
stateDiagram-v2
  [*] --> Requested: create
  Requested --> Proposed: 写入提案和验证用例
  Proposed --> PreflightPassed: materialize 和 preflight
  PreflightPassed --> ChangesRequested: review changes_requested
  ChangesRequested --> Proposed: 新的不可变轮次
  PreflightPassed --> Rejected: review rejected 和 record-decision
  PreflightPassed --> Approved: review approved 和 record-decision
  Approved --> CandidateBuilt: build-candidate
  CandidateBuilt --> ReadyToApply: compare 通过
  CandidateBuilt --> ValidationFailed: compare 失败
  ReadyToApply --> Applied: apply 且准确确认
  Rejected --> [*]
  ValidationFailed --> [*]
  Applied --> [*]
```

每个轮次只追加。要求修改的审核必须创建新的编号轮次；已有 proposal、preflight 和 review 文件保持不可变。`maxReviewRounds` 限制循环次数。

## 配置

工作区根目录必须包含 `maintenance.json`：

```json
{
  "formatVersion": 1,
  "corpusPath": "corpus.jsonl",
  "currentIndexDir": "index",
  "cacheRoot": ".cache/knowledge-maintenance",
  "modelCacheDir": "model-cache",
  "derivedCacheDir": "document-cache",
  "vectorCacheDir": "vector-cache",
  "coreValidationCasesPath": "core-validation-cases.jsonl",
  "embeddingBatchSize": 32,
  "maxReviewRounds": 3,
  "targetMaxRank": 5,
  "maxRecall10Regression": 0.01,
  "maxNdcg10Regression": 0.01
}
```

所有路径都相对工作区，并且必须保持在工作区内。完整字段约束和默认值见[维护工作区配置](configuration.zh.md#maintenance-workspace-configuration)。

## 完整流程

### 1. 冻结请求

```sh
dsh-knowledge-maintenance create \
  --workspace ./knowledge-repository \
  --change kc-20260914-policy-refresh \
  --summary '更新退款政策' \
  --intent '使用已引用的现行政策替换过期文本' \
  --requested-by operator
```

`create` 要求配置语料由 Git 跟踪、工作树干净，并且与 `HEAD` 字节一致。它记录仓库 revision、语料 SHA-256 和当前索引指纹。变更标识必须匹配 `kc-YYYYMMDD-<lowercase-id>`。

### 2. 记录证据

证据追加到 `evidence.jsonl`。每条记录包含类型、locator、获取时间、说明和准确 SHA-256；仓库证据还可以绑定 revision 和可选 excerpt。CLI 将证据视为不可信字节，并在接受断言引用前校验摘要。

证据 locator 不授予网络或文件系统权限。编排层必须在自身授权策略下收集和保存证据。

### 3. 生成提案与验证用例

Proposer 在下一个轮次目录中写入一个不可变 `proposal.json` 和 `validation-cases.jsonl`。提案包含：

- 引用证据标识的重要断言；
- 原子 `add`、`replace` 或 `remove` 操作；
- 操作与断言的关联；
- replace 和 remove 的预期基线文档 SHA-256；
- 保留不确定性的可选限定说明。

Proposer 不编辑 `corpus.jsonl`。操作只应用到物化副本。

### 4. 物化与预检

```sh
dsh-knowledge-maintenance materialize \
  --workspace ./knowledge-repository \
  --change kc-20260914-policy-refresh \
  --round 1

dsh-knowledge-maintenance preflight \
  --workspace ./knowledge-repository \
  --change kc-20260914-policy-refresh \
  --round 1
```

物化会重新校验基线语料摘要和每个预期文档摘要，确定性应用操作，保持每行一个对象的 Generic JSONL，并在 `cacheRoot` 下写入候选语料和源 diff。

预检不加载检索索引或模型。它校验证据摘要、断言覆盖、操作引用、文档生效区间、替代关系、唯一标识、候选摘要稳定性和必要验证用例覆盖。预检失败仍会写入不可变报告，并以非零状态退出。

### 5. 独立审核与最终决策

Reviewer 读取证据、提案、验证用例、物化候选和源 diff，并记录 finding 和一个合法决策：

- `approved`：允许进入候选构建；
- `changes_requested`：必须创建新的不可变提案轮次；
- `rejected`：变更结束，不构建候选。

Reviewer 应使用新的 Agent 或人工审核上下文，并且不能接收 Proposer 的隐藏推理。审核记录引用具体证据、断言、操作和 finding，而不是批准自由文本。

最终审核完成后执行：

```sh
dsh-knowledge-maintenance record-decision \
  --workspace ./knowledge-repository \
  --change kc-20260914-policy-refresh \
  --round 1
```

命令将决策绑定到准确的 proposal、preflight 和 review 摘要。

### 6. 构建候选索引

```sh
dsh-knowledge-maintenance build-candidate \
  --workspace ./knowledge-repository \
  --change kc-20260914-policy-refresh
```

候选构建复制当前索引的 tokenizer、分块、分析器、Dense 标识、Exact/HNSW 选择和存储设置，不允许提案改变检索实现参数。

配置后，构建器使用 `derivedCacheDir` 和 `vectorCacheDir`。如果当前索引保留 Exact 向量，会先验证并导入向量缓存。仅元数据修改因此可以编码零个向量；正文修改只编码缺失的 Dense 输入。候选仍会生成完整的新 SQLite、Exact 顺序和所需 HNSW 图。

失败后会删除不完整候选目录。重复命令可以复用完整候选和匹配的构建报告。

### 7. 对照 Current 与 Candidate

```sh
dsh-knowledge-maintenance compare \
  --workspace ./knowledge-repository \
  --change kc-20260914-policy-refresh
```

命令为当前索引和候选索引加载相互独立的 Provider，并向两边发送相同查询、结果数量、策略和解析后的 `asOf`。它写入被忽略的详细对照报告和不可变 `candidate-validation.json` 摘要。

验证用例分为四类：

| 类型 | 目的 | 默认强制规则 |
| --- | --- | --- |
| `target` | 必须检索到已修改或新增的目标证据 | 必需文档排名不低于 `maxRequiredRank`，未配置时使用 `targetMaxRank` |
| `forbidden` | 不得返回已删除、过期或不安全证据 | 所有列出的文档都禁止出现 |
| `temporal` | 在显式时间点正确处理有效期 | 必需排名默认使用 `targetMaxRank`，禁止文档仍禁止出现 |
| `regression` | 现有查询质量保持稳定 | 默认参与聚合指标；只有声明 `maxRequiredRank` 或禁止文档时才作为单条关键用例 |

Current/Candidate 聚合指标包含 Recall@10、MRR@10、nDCG@10 和 Success@10。Candidate 的 Recall@10 和 nDCG@10 降幅不能超过配置阈值。任何定向、禁止、时间或显式关键回归失败都会阻止应用。

除非流程另行冻结完全一致的 reranker 运行配置，否则拒绝 reranker 验证用例。`agent` 用例属于编排场景，不属于确定性检索对照。

### 8. 人工确认后应用

```sh
dsh-knowledge-maintenance apply \
  --workspace ./knowledge-repository \
  --change kc-20260914-policy-refresh \
  --confirm kc-20260914-policy-refresh \
  --operator operator
```

`--confirm` 必须与 `--change` 完全相同。替换前命令会重新检查：

- 源语料工作树干净且基线摘要未变；
- 当前索引指纹未变；
- 已批准 proposal、preflight、review 和 decision 摘要；
- 候选语料和索引指纹；
- 通过的 validation 和对照报告摘要。

命令 fsync 候选语料并只原子替换 `corpus.jsonl`，不会把候选索引切换到生产环境。操作者必须检查最终源码和审计 diff，再使用仓库既有 commit 与发布流程。

## 中断恢复

应用会在原子 rename 前写入被忽略的 pending 记录。如果进程在替换后、`application.json` 写入前停止，重复执行 `apply` 会校验 pending 记录和最终语料摘要，并完成持久审计记录。Rename 前中断不会修改源语料。

Embedding 批次独立提交到向量缓存，因此失败的候选构建可以复用已完成批次。物化候选和完整候选索引按不可变输入摘要寻址，只有所有记录关联仍匹配时才允许复用。

## 操作检查

批准应用前检查：

1. 证据字节及记录摘要；
2. 提案的断言、限定说明和操作到证据的关联；
3. 物化源 diff；
4. 预检和 Reviewer finding；
5. 候选构建统计，尤其是文档和向量复用；
6. 定向、禁止、时间、关键和聚合回归结果；
7. 应用后的最终工作树 diff。

对照通过表示配置的检查没有发现阻塞性检索回归，不代表每项修改断言已被证明真实、查询集完整或部署已获授权。

## 限制

- 只支持 Generic JSONL 和一个 Git 管理的语料。
- 流程假设单个操作者控制的工作区和本地命令串行化，不提供分布式锁。
- 证据存储和访问控制仍由外部系统负责。
- Reviewer 质量是一种审核信号，不是事实正确性的形式化证明。
- 即使全部向量复用，HNSW 仍需要完整重建。
- 大型提案可能超过 Agent 上下文，证据选择和变更范围必须受限。
- 应用只修改源语料；Git 发布和运行时索引切换仍是显式独立操作。
