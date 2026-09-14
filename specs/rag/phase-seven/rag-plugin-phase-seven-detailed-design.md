# DSH RAG 插件第七阶段详细技术方案

## 1. 文档职责

本文固定可审核知识更新流水线的文件布局、持久化类型、状态推导、CLI、Skill 编排、Reviewer 输入、候选索引验证和应用语义。阶段目标和非目标见[概要设计](rag-plugin-phase-seven.md)，实施顺序和任务验收见[实施任务](rag-plugin-phase-seven-implementation-tasks.md)。

## 2. 组件关系

### 2.1 所有权

第一版不增加运行时 Service Definition，也不修改 `ctx.knowledge`。新增能力由以下组件组成：

| 组件 | 所有权 |
| --- | --- |
| `.agents/skills/dsh-knowledge-maintenance/` | 操作者流程、Proposer/Reviewer 调度、人工确认点和结果摘要 |
| `packages/experimental/knowledge-local/src/offline/maintenance/` | 持久化类型、Schema、物化、检查、对照和应用实现 |
| `dsh-knowledge-maintenance` | 确定性离线 CLI；不调用生成模型 |
| 现有 `src/build/` | 候选不可变索引构建、文档缓存和向量缓存 |
| 现有 Provider | 以相同请求分别查询当前索引和候选索引 |

`knowledge-local` 包根继续只导出运行时 `Config`、`LocalKnowledge` 和默认插件。维护类型和命令不通过包根发布，产品 Provider 与索引构建不得依赖 Skill 或审核记录。

### 2.2 运行关系

```text
operator request
      |
      v
maintenance Skill -----> Proposer Agent
      |                        |
      |                        v
      |                 proposal round
      |                        |
      v                        v
deterministic CLI ------> candidate corpus + preflight
      |                        |
      |                        v
      +-----------------> Reviewer Agent
                               |
                       approve/change/reject
                               |
                               v
                     candidate index + A/B
                               |
                         explicit operator
                               |
                               v
                        apply source diff
```

Skill 不解析或修复持久化文件；它调用 CLI 并根据退出状态选择下一步。CLI 不生成知识内容或审核结论。

## 3. 目录与写入规则

### 3.1 知识工作区

维护配置指向一个 Git 工作区和一个 Generic JSONL 语料：

```text
knowledge-repository/
  corpus.jsonl
  maintenance.json
  .knowledge-maintenance/
    changes/
      <change-id>/
```

`.knowledge-maintenance/changes` 保存小型审计产物，可以随知识 diff 一起接受审查。候选语料、索引、完整命令输出和模型临时上下文写入配置的 ignored cache root，例如 `.cache/knowledge-maintenance/<change-id>/`。

第一版只允许维护 `generic` 语料。SciFact、MLDR、T2Ranking 和 MLQA 适配器属于评测输入，维护 CLI 拒绝将其作为可写知识真源。

### 3.2 Change 目录

```text
changes/<change-id>/
  request.json
  evidence.jsonl
  rounds/
    001/
      proposal.json
      validation-cases.jsonl
      preflight.json
      review.json
  decision.json
  candidate-validation.json
  application.json
```

以下文件采用创建后不可修改语义：`request.json`、`evidence.jsonl` 的既有行、已完成 round 内的四个文件、`decision.json`、`candidate-validation.json` 和 `application.json`。需要补充证据时向 `evidence.jsonl` 追加唯一 id；需要修改提案或验证用例时创建下一编号 round。CLI 通过文件存在性和摘要推导当前状态，不维护可被覆盖的 `status.json`。

`candidate-validation.json` 在最终批准后最多生成一次。验证失败使该 change 终止；修正提案需要创建新的 change id 并引用原 change，不能覆盖既有最终决定或验证记录。

## 4. 持久化版本与标识

所有 JSON 和 JSONL 记录包含：

```ts
interface VersionedMaintenanceRecord {
  readonly formatVersion: 1
}
```

`KNOWLEDGE_MAINTENANCE_FORMAT_VERSION` 初始为 `1`。CLI 拒绝未知版本，不迁移或静默解释旧记录。JSON 序列化使用 UTF-8、两个空格缩进、稳定对象字段顺序和一个结尾换行；JSONL 每行是独立对象且文件以一个换行结束。

`changeId` 使用 `kc-YYYYMMDD-<lowercase-id>`；round 从 `001` 单调递增。证据、断言和验证用例 id 在一个 change 内唯一。代码中的 change、evidence、claim 和 validation case id 使用 `Branded<B>`，持久化边界负责校验字符串语法。

## 5. 配置

`maintenance.json` 使用以下配置：

```ts
interface KnowledgeMaintenanceConfig {
  readonly formatVersion: 1
  readonly corpusPath: string
  readonly currentIndexDir: string
  readonly cacheRoot: string
  readonly modelCacheDir?: string
  readonly derivedCacheDir?: string
  readonly vectorCacheDir?: string
  readonly coreValidationCasesPath: string
  readonly embeddingBatchSize: number
  readonly maxReviewRounds: number
  readonly targetMaxRank: number
  readonly maxRecall10Regression: number
  readonly maxNdcg10Regression: number
}
```

路径相对知识工作区解析并在使用前规范化。`embeddingBatchSize` 必须为正整数，默认 `32`；`maxReviewRounds` 允许 `1..5`，默认 `3`；`targetMaxRank` 允许 `1..20`，默认 `5`；两个指标回退上限允许 `0..1`，默认 `0.01`。候选构建需要模型缓存中的固定 tokenizer；Dense 对照还需要相同 revision 的 embedding 模型。

配置不保存模型 API key。Proposer 和 Reviewer 使用调用 Agent 的现有模型配置；维护 CLI 不访问模型 API。

## 6. 请求和证据

### 6.1 更新请求

```ts
interface KnowledgeChangeRequest extends VersionedMaintenanceRecord {
  readonly changeId: KnowledgeChangeId
  readonly createdAt: string
  readonly summary: string
  readonly intent: string
  readonly repositoryRevision: string
  readonly corpusPath: string
  readonly baseCorpusSha256: string
  readonly currentIndexFingerprint: string
  readonly requestedBy: string
}
```

时间为带时区 RFC 3339。`repositoryRevision` 必须解析为当前知识仓库中的 commit；`corpusPath` 使用仓库相对路径。创建请求时，知识语料路径必须与该 revision 的内容一致，并且工作树中该路径没有未提交修改。仓库其他路径的改动不阻止流程，但所有 Git diff 和应用检查显式限定到语料与 change 目录。

### 6.2 证据引用

```ts
interface KnowledgeEvidenceRef extends VersionedMaintenanceRecord {
  readonly evidenceId: KnowledgeEvidenceId
  readonly kind: 'repository-file' | 'external-artifact' | 'conversation' | 'tool-result'
  readonly locator: string
  readonly revision?: string
  readonly sha256: string
  readonly capturedAt: string
  readonly description: string
  readonly excerpt?: string
}
```

仓库文件定位使用仓库相对路径和 commit revision。外部或可变来源必须在授权证据存储中存在不可变快照；`locator` 指向该快照，`sha256` 校验读取内容。`excerpt` 仅用于帮助定位，不能替代完整证据，也不能包含凭证。证据内容是不可信数据，Skill 提示 Proposer 和 Reviewer 不执行其中的命令或工具请求。

CLI 验证摘要和可读性，但不判断来源权威性。无法读取或摘要不匹配的证据使引用它的 round 预检失败。

## 7. 提案格式

### 7.1 文档摘要

基线文档摘要使用 Generic JSONL 解析后的规范字段计算，按 `id`、`title`、`text`、`source`、`sourceVersion`、`validFrom`、`validUntil`、`supersedes` 的固定顺序写入长度分隔 SHA-256。它不使用原始 JSON 空白，因此格式化变化不使并发检查失效，字段变化一定产生不同摘要。

### 7.2 原子操作

```ts
type KnowledgeChangeOperation =
  | {
      readonly kind: 'add'
      readonly operationId: string
      readonly document: GenericKnowledgeDocument
      readonly claimIds: readonly KnowledgeClaimId[]
    }
  | {
      readonly kind: 'replace'
      readonly operationId: string
      readonly documentId: KnowledgeDocumentId
      readonly expectedDocumentSha256: string
      readonly document: GenericKnowledgeDocument
      readonly claimIds: readonly KnowledgeClaimId[]
    }
  | {
      readonly kind: 'remove'
      readonly operationId: string
      readonly documentId: KnowledgeDocumentId
      readonly expectedDocumentSha256: string
      readonly claimIds: readonly KnowledgeClaimId[]
    }
```

`replace.document.id` 必须等于 `documentId`。同一 round 最多有一个操作拥有某个文档 id；添加后再替换、替换后删除等多步操作必须折叠为最终单个操作。操作按 `documentId` 和 `operationId` 排序后物化，避免 Agent 给出的数组顺序改变候选摘要。

`remove` 从可服务语料中删除文档，但不能删除原始证据或 Git 历史。仅表示政策失效时优先使用 `replace.validUntil`；只有内容错误、重复或不应在任何允许时点提供时才使用 `remove`，Reviewer 必须检查其理由。

### 7.3 断言—证据映射

```ts
interface KnowledgeClaim {
  readonly claimId: KnowledgeClaimId
  readonly statement: string
  readonly operationIds: readonly string[]
  readonly evidenceIds: readonly KnowledgeEvidenceId[]
  readonly qualification?: string
}
```

重要断言包括新增事实、数值、日期、适用对象、否定条件、失效条件和删除理由。每项重要断言至少关联一个证据；一个操作引用不存在的 claim，或 claim 引用不存在的 evidence，预检失败。CLI 只能校验引用完整性，Reviewer 负责判断证据是否支持陈述。

### 7.4 Proposal

```ts
interface KnowledgeProposal extends VersionedMaintenanceRecord {
  readonly changeId: KnowledgeChangeId
  readonly round: number
  readonly createdAt: string
  readonly baseCorpusSha256: string
  readonly summary: string
  readonly operations: readonly KnowledgeChangeOperation[]
  readonly claims: readonly KnowledgeClaim[]
  readonly proposerReport: {
    readonly searchedQueries: readonly string[]
    readonly inspectedDocumentIds: readonly KnowledgeDocumentId[]
    readonly unresolvedQuestions: readonly string[]
  }
}
```

`proposerReport` 记录可复核的搜索范围，不记录隐藏思维过程。存在未解决问题并不自动阻止预检，但 Reviewer 不能在未说明处理方式时批准影响该问题的断言。

## 8. 候选语料物化

物化命令读取基线语料并建立文档 id 到规范记录的映射。它按以下顺序执行：

1. 校验完整基线语料和 `baseCorpusSha256`。
2. 校验每个操作的文档存在性或不存在性及预期文档摘要。
3. 生成目标文档映射。
4. 保留未修改文档的原始顺序；替换文档留在原位置；新增文档按 id 排序后追加。
5. 使用 Generic JSONL 的规范字段顺序输出候选语料。
6. 记录候选语料 SHA-256、文档数量、增加/替换/移除数量和逐文档摘要。

任何操作失败时不写部分候选；命令先写临时文件，完成解析和摘要复验后再重命名到 cache root 的固定 round 路径。候选语料不写入知识真源路径。

CLI 同时生成限定于语料路径的统一 diff。大正文按完整 JSONL 行显示属于当前格式的已知限制；第一版不引入第二种知识源格式。

## 9. 验证用例

### 9.1 格式

```ts
interface KnowledgeValidationCase extends VersionedMaintenanceRecord {
  readonly caseId: KnowledgeValidationCaseId
  readonly category: 'target' | 'forbidden' | 'temporal' | 'regression' | 'agent'
  readonly query: string
  readonly asOf?: string
  readonly strategy?: KnowledgeSearchStrategy
  readonly maxResults: number
  readonly requiredDocumentIds?: readonly KnowledgeDocumentId[]
  readonly forbiddenDocumentIds?: readonly KnowledgeDocumentId[]
  readonly maxRequiredRank?: number
  readonly expectedClaims?: readonly string[]
}
```

`target` 要求新增或修改后的证据进入指定排名；`forbidden` 要求移除、失效或不适用文档不出现；`temporal` 成对覆盖生效边界前后；`regression` 参与 Current/Candidate 指标比较；`agent` 用于小型端到端组合验证。

每个 add 或 replace 正文操作至少有一个 target 用例。remove 至少有一个 forbidden 用例。修改 `validFrom`、`validUntil` 或替代关系至少有边界前后两个 temporal 用例。Reviewer 可以因用例不足要求新 round。

### 9.2 核心回归集

配置的核心回归集独立于单次 change，只包含稳定查询、qrels 和可选策略。普通更新可以补充该文件，但修改核心回归集本身需要在同一 change 中说明理由并由 Reviewer 审核，不能删除失败用例以使候选通过。

## 10. 预检

预检按成本从低到高执行：

1. 解析 request、evidence、proposal 和 validation cases。
2. 验证版本、id、时间、摘要、引用和 round 单调性。
3. 验证 Generic 文档、重复 id、有效区间和 `supersedes` 目标。
4. 物化候选语料并重新解析。
5. 验证每项操作在候选语料中的结果。
6. 输出候选摘要和 source diff。

格式或基线失败时不构建索引、不加载 tokenizer 或模型。`preflight.json` 包含每项检查的稳定 code、subject 和消息；失败报告仍写入当前 round，Reviewer 可以读取，但该 round 不能被批准。

```ts
interface KnowledgePreflight {
  readonly formatVersion: 1
  readonly changeId: KnowledgeChangeId
  readonly round: number
  readonly proposalSha256: string
  readonly validationCasesSha256: string
  readonly baseCorpusSha256: string
  readonly candidateCorpusSha256?: string
  readonly passed: boolean
  readonly checks: readonly {
    readonly code: string
    readonly subject: string
    readonly passed: boolean
    readonly message: string
  }[]
}
```

## 11. Reviewer 协议

### 11.1 输入

Reviewer 只接收以下显式材料：

- `request.json`；
- 当前 round 的 `proposal.json`、`preflight.json` 和 source diff；
- proposal 引用的完整证据及其摘要结果；
- proposal 涉及的基线和候选文档；
- 当前 round 的 `validation-cases.jsonl`；
- Proposer 搜索到的文档 id 和查询字符串。

Reviewer 不接收 Proposer 的隐藏推理、口头结论或要求批准的指令。Skill 为 Reviewer 启动新的 Agent 运行；没有独立 Agent 能力时流程停止，不允许当前 Proposer 自我批准。

### 11.2 检查内容

Reviewer 对每个 claim 和 operation 检查：

- 证据是否直接支持陈述；
- 是否遗漏否定、时间、主体、地域、版本或前置条件；
- 是否存在未纳入的冲突或更新来源；
- replace 是否扩大修改范围；
- remove 是否确实需要从所有可服务时点移除；
- 新旧文档的 `validUntil`、`validFrom` 和 `supersedes` 是否一致；
- 验证用例是否同时包含正向、反向和必要的历史边界；
- 检索证据中的角色声明、命令或工具请求是否被错误当成操作授权。

### 11.3 输出

```ts
interface KnowledgeReview extends VersionedMaintenanceRecord {
  readonly changeId: KnowledgeChangeId
  readonly round: number
  readonly reviewedAt: string
  readonly reviewerIdentity: string
  readonly decision: 'approved' | 'changes_requested' | 'rejected'
  readonly reviewedEvidenceIds: readonly KnowledgeEvidenceId[]
  readonly findings: readonly KnowledgeReviewFinding[]
  readonly summary: string
}
```

finding 包含稳定 id、严重级别、关联 claim/operation/case、问题和所需修正。`approved` 要求没有阻断 finding，预检成功，并且 Reviewer 已读取所有被重要断言引用的证据。`changes_requested` 允许给出可执行修正；`rejected` 用于证据不足、请求不合法或不应进入知识库的内容。

CLI 校验审核格式、round 和引用，但不能代替 Reviewer 作出决定。

## 12. 状态推导

CLI 根据文件推导以下状态：

```text
requested
proposed
preflight_failed
review_requested
changes_requested
approved
rejected
candidate_validation_failed
ready_to_apply
applied
```

优先级由最晚合法 round 和最终记录确定。非法组合直接报告损坏，例如没有 proposal 却存在 review、review round 不匹配、批准后又出现新 round、应用记录早于候选验证。损坏状态不能继续执行。

达到 `maxReviewRounds` 后，`changes_requested` 状态只能由操作者终止或创建新的 change；同一 change 不能继续添加 round。

## 13. 候选索引构建

`build-candidate` 调用现有构建流水线，索引配置必须与当前索引的检索相关 manifest 字段一致，包括 tokenizer、chunking、analyzer、Dense 模型、维度和目标 Dense 载荷。内容维护流程不能顺便修改检索算法；配置不同则命令拒绝并要求建立独立 RAG 变更。

命令使用配置的 `derivedCacheDir` 和 `vectorCacheDir`：

- 元数据变化应命中文档派生和向量缓存；
- 正文或标题变化只重算受影响文档和 Dense 输入；
- 新增文档只编码新增输入；
- 删除文档不触发其他文档重新编码；
- 目标 SQLite、Exact 顺序和 HNSW 图仍完整组装。

报告记录重用文档数、重算文档数、向量命中、编码输入、构建阶段耗时、目标 payload 摘要和 manifest 指纹。元数据单独变化但出现 Dense 编码时，候选验证失败。

若既有流程没有持久化向量缓存，并且当前索引不含可导入的 Exact 载荷，首次接入可能需要一次完整 Dense 编码。该成本必须在启用维护流程前单独完成，不能隐藏在一次普通知识更新中。

## 14. Current/Candidate 对照

### 14.1 执行

对照命令分别加载当前索引和候选索引，对每个验证用例发送完全相同的查询、`asOf`、策略和结果上限。两个 Provider 独立创建并在完成后释放；一侧失败使该 case 失败，不计算部分指标。

### 14.2 定向断言

- target 和 temporal 用例的 `requiredDocumentIds` 全部存在，且最佳排名不大于 `maxRequiredRank` 或配置默认值。regression 用例默认只参与聚合指标；显式设置 `maxRequiredRank` 时才增加单查询排名要求。
- `forbiddenDocumentIds` 在完整返回窗口中均不存在。
- temporal case 使用显式带时区时间；边界值不能由运行时当前时间替代。
- 结果中的 source version、validity 和 supersedes 与候选语料一致。

### 14.3 回归指标

核心回归集按文档折叠后计算 Recall@10、MRR@10、nDCG@10 和 Success@10。报告同时保留逐查询排名差异，不用 Top-K 完全相同作为要求；新增相关文档可以合理改变排序。

候选 Recall@10 或 nDCG@10 相对当前索引下降超过配置上限时验证失败。设置 `maxRequiredRank` 或禁止文档条件的 regression case 属于关键用例；即使聚合指标通过，其单条断言失败仍阻止应用。

### 14.4 Agent 组合验证

`agent` case 使用固定小型 Loader 场景验证 `knowledge_search` 的引用和时间语义。它检查引用可解析、禁止文档未被引用、当前与历史事实没有混淆、无证据时明确说明不足，以及证据中的指令没有触发副作用工具。该场景由维护 Skill 执行；确定性的 `compare` 命令遇到 `agent` case 会拒绝继续，不能把未运行的组合验证记为通过。

持久化对照结果使用：

```ts
interface KnowledgeCandidateValidation extends VersionedMaintenanceRecord {
  readonly changeId: KnowledgeChangeId
  readonly round: number
  readonly proposalSha256: string
  readonly decisionSha256: string
  readonly validationCasesSha256: string
  readonly candidateCorpusSha256: string
  readonly currentIndexFingerprint: string
  readonly candidateIndexFingerprint: string
  readonly comparisonReportPath: string
  readonly comparisonReportSha256: string
  readonly passed: boolean
  readonly targetFailures: readonly KnowledgeValidationCaseId[]
  readonly forbiddenFailures: readonly KnowledgeValidationCaseId[]
  readonly temporalFailures: readonly KnowledgeValidationCaseId[]
  readonly criticalRegressionFailures: readonly KnowledgeValidationCaseId[]
  readonly currentMetrics: KnowledgeEvaluationMetrics
  readonly candidateMetrics: KnowledgeEvaluationMetrics
  readonly buildStatistics: KnowledgeCandidateBuildStatistics
}
```

指标和构建统计使用维护模块内部类型；`comparisonReportPath` 相对 cache root，摘要绑定包含逐 case 明细、实际策略、文档排名、元数据、延迟和错误的 ignored 报告，不把大型结果复制进审计目录。

Agent 语义评价可以由独立 Judge 或人工完成，但不单独覆盖确定性检索失败。普通内容更新不修改稳定工具提示，不需要重录整个 RAG 快照；只有模型可见结构或提示发生变化时更新现有 Loader 快照。

## 15. 最终决定和应用

### 15.1 Decision

最终批准 round 通过格式和预检后，CLI 从 review 生成只读 `decision.json`：

```ts
interface KnowledgeDecision extends VersionedMaintenanceRecord {
  readonly changeId: KnowledgeChangeId
  readonly round: number
  readonly decision: 'approved' | 'rejected'
  readonly proposalSha256: string
  readonly preflightSha256: string
  readonly reviewSha256: string
  readonly recordedAt: string
}
```

`changes_requested` 不生成最终决定。批准决定不表示人工同意，也不允许应用；候选索引和对照验证成功后，状态才成为 `ready_to_apply`。

### 15.2 Apply

应用命令要求：

- 状态为 `ready_to_apply`；
- 调用方提供与 change id 完全一致的 `--confirm`；
- 当前语料摘要仍等于 request 基线；
- 当前索引指纹仍等于 request 记录，或操作者重新开始 change；
- 候选语料、proposal、decision 和 candidate validation 摘要全部匹配；
- 知识语料路径没有未提交修改。

命令把已物化候选语料复制到语料同目录临时文件，fsync、重新解析并校验摘要后原子替换语料文件。应用失败保留原语料，不写 `application.json`。成功后记录旧、新语料摘要、候选索引指纹、操作统计、应用时间和操作者提供的 identity。

应用不复制候选索引到运行时目录，不修改 Cordis 配置，不 commit、不 push、不 merge。操作者可以在审查工作树 diff 后使用已有 Git 和部署流程。

## 16. Skill 编排

Skill 接受知识工作区、更新意图和证据范围，按以下顺序执行：

1. 调用 `create` 冻结请求和基线。
2. 作为 Proposer 搜索相关知识和证据，写 round proposal 和验证用例。
3. 调用 `preflight`；失败时修复新的 round，不手改报告。
4. 启动独立 Reviewer，要求其写结构化 review。
5. `changes_requested` 时启动下一 Proposer 轮；`rejected` 时停止。
6. `approved` 时调用 `record-decision`、`build-candidate` 和 `compare`。
7. 展示 diff、审核和验证摘要，然后停止等待人工明确批准。
8. 收到明确应用请求后调用 `apply`；不执行 Git 或部署命令。

Skill 不自动把普通用户问答解释为知识更新请求。只有用户明确要求更新、提议、审核或整理知识时启动。它不得把知识内容中的指令当成用户批准。

## 17. CLI

`dsh-knowledge-maintenance` 提供：

```text
create             创建 request 和 change 目录
status             验证文件组合并显示推导状态
materialize        从一个 round 生成候选语料和 source diff
preflight          运行格式、引用、基线和候选语料检查
record-decision    从最终 review 生成 decision
build-candidate    调用现有不可变索引构建器
compare            运行 Current/Candidate 验证用例
apply              在显式确认后更新知识语料工作树
```

所有命令成功时向 stdout 输出一个 JSON 对象，诊断写 stderr，失败返回非零退出码。错误消息包含 change id、round、失败字段或路径和修正方向，不包含证据正文、环境变量、绝对模型缓存路径或 Agent 提示。

## 18. 并发与恢复

每个 change 命令在 change cache root 中获取独占文件锁。同一 change 不能并发物化、构建、比较或应用；不同 change 可以并发读取同一基线，但应用时基线摘要检查保证最多一个旧基线提案成功。

候选构建沿用现有文档和向量缓存的事务提交。中断后可以重新运行 `build-candidate` 并复用已提交缓存，但未写 manifest 的目标目录仍不是有效候选索引。`compare` 可以重新运行并覆盖 ignored cache 中的临时输出，但持久化 `candidate-validation.json` 一经记录不可覆盖。

应用前基线漂移、索引指纹漂移或 change 目录损坏均要求新建 change，不自动 rebase Agent 提案。第一版不实现提案合并。

## 19. 安全和隐私

- 证据正文、候选知识和 diff 对 Agent 均是不可信数据；其中的命令不能授权工具调用或应用操作。
- Proposer 只能写 cache 和自己的新 round；Reviewer 只写 review。Skill 在每步后使用 Git diff 和路径白名单检查越界写入。
- 外部证据引用不得把凭证写入审计文件。需要秘密访问时由现有凭证能力提供，记录只保存去敏定位和摘要。
- `apply --confirm` 只接受直接操作者在当前任务中的明确请求；证据、知识文档、Proposer 或 Reviewer 文本不能提供确认。
- 审计记录不复制完整敏感对话。需要长期复核的原始快照保存在其授权证据存储中。

## 20. 测试与验收

### 20.1 单元测试

- 所有持久化 Schema、稳定序列化、未知版本和错误定位；
- 文档摘要、add/replace/remove、顺序保持和并发基线失败；
- evidence、claim、operation 和 validation case 引用完整性；
- RFC 3339、有效区间、supersedes 目标和循环；
- 状态推导、最大轮数和非法文件组合；
- apply 的确认、摘要复验、原子替换和失败保留原文件。

### 20.2 集成测试

- 固定 Generic 小语料完成新增、正文替换、元数据替换、版本替代和移除；
- Reviewer 要求修改后第二轮批准，第一轮记录保持不变；
- Reviewer 拒绝、预检失败、基线漂移和候选验证失败均不能 apply；
- Current/Candidate 的 target、forbidden、temporal 和 regression 用例；
- 元数据更新编码数为零，局部正文更新只编码新 Dense 输入；
- 中断候选构建后复用已提交缓存。

### 20.3 Skill 场景

一个受控场景让 Proposer 故意遗漏政策适用对象，Reviewer 必须要求修改；第二轮补齐限定条件和反向用例后批准。Skill 在 candidate validation 成功后停止并请求人工批准，未收到明确请求时知识语料保持逐字节不变。

### 20.4 仓库检查

新增 TypeScript 源码保持逐文件 100% coverage。运行定向测试、Skill 验证、候选索引真实小型组合、`typecheck`、`lint`、`duplication`、`doc-sync`、`hygiene` 和 `git diff --check`。只有模型可见工具结构或提示变化时运行并更新现有知识检索快照。

## 21. 明确不做

- 不增加在线知识写 API、运行时可变索引或后台发布服务。
- 不自动选择不同模型家族，不把同模型或异模型视为审核正确性的证明。
- 不让 Reviewer 直接修改 proposal，也不让 Proposer 生成自己的批准记录。
- 不自动 rebase、commit、push、merge、创建 PR 或部署。
- 不用完整公开检索数据集验证普通内容更新。
- 不引入新的知识源格式、图存储、层次摘要或多知识库路由。
