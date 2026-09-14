# DSH RAG 插件第七阶段实施任务

## 1. 交付原则

本阶段先固定持久化记录和确定性候选生成，再接候选索引与检索对照，最后编写 Agent Skill。不得先用提示词拼接一条无法恢复的演示流程，再补状态和校验。每个任务保持知识真源、审计记录和索引派生物的所有权分离。

实现不自动 commit、push、merge 或部署。任何任务需要运行真实 Proposer 或 Reviewer 时，只使用固定小型证据和语料；不向模型发送完整评测数据集，不执行全量 Dense 重建。

## 2. 成本与依赖

| 任务 | 预计成本 | 依赖 | 主要产物 |
| --- | ---: | --- | --- |
| T0 基线与固定场景 | 1–2 人日 | 无 | 小型知识仓库、证据和验收查询 |
| T1 持久化类型与 Schema | 2 人日 | T0 | record parser、稳定序列化、状态推导 |
| T2 候选语料物化 | 2 人日 | T1 | add/replace/remove、摘要和 diff |
| T3 预检与验证用例 | 2–3 人日 | T1、T2 | preflight、时间和引用检查 |
| T4 候选索引构建 | 1–2 人日 | T2、T3 | 缓存复用、候选 manifest 记录 |
| T5 Current/Candidate 对照 | 2–3 人日 | T3、T4 | 定向、禁止、时间和回归报告 |
| T6 Reviewer 协议 | 1–2 人日 | T1、T3 | review Schema、轮次和 decision |
| T7 维护 Skill | 2–3 人日 | T3、T5、T6 | Proposer/Reviewer 编排和人工停止点 |
| T8 显式应用与恢复 | 1–2 人日 | T5、T6 | apply、基线漂移和审计记录 |
| T9 组合验收与文档 | 1–2 人日 | 全部 | 场景、报告、说明和仓库检查 |

总成本预计 12–18 人日。T4 复用现有索引构建器，不把 HNSW 增量更新或新的发布服务计入本阶段。

## 3. 依赖图

```text
T0 fixed corpus/evidence/cases
 |
 v
T1 records + schemas + state
 |            |
 v            v
T2 materialize   T6 review protocol
 |
 v
T3 preflight + validation cases
 |            |
 v            v
T4 candidate index ----> T5 current/candidate compare
                              |
                  T6 ---------+
                              v
                         T7 maintenance skill
                              |
                              v
                         T8 explicit apply
                              |
                              v
                         T9 acceptance
```

T4 可以在 T6 前完成，但 T5 的正式通过结果只有 Reviewer 最终批准后才能写入持久化 validation record。T8 必须依赖 T5 与 T6，不能只凭候选索引构建成功应用知识变更。

## 4. T0：基线、样本和范围冻结

### 实施

- 建立一个独立临时 Git 知识仓库 fixture，包含固定 `generic` JSONL、核心回归查询和当前格式 4 索引。
- 固定原始证据样本：新增政策、正文修订、仅元数据变化、新版替代旧版、错误内容移除和互相冲突来源。
- 固定一个遗漏适用对象的提案，供 Reviewer `changes_requested` 场景使用。
- 固定一个证据无法支持结论的提案，供 Reviewer `rejected` 场景使用。
- 记录基线语料 SHA-256、逐文档摘要、索引指纹和固定查询结果。
- 明确 fixture 和完整报告不包含本机绝对路径、凭证或真实用户信息。

### 验收

- fixture 可以用现有构建器重复生成相同语料语义和 Exact 向量。
- target、forbidden、temporal 和 regression 四类确定性用例都有至少一个样本。
- 测试数据足以证明“完整索引重新组装”与“未变化向量不重新编码”的区别。

## 5. T1：持久化类型、Schema 与状态

### 实施

- 在 `src/offline/maintenance/records.ts` 定义 branded ids 和 TypeScript 类型。
- 为 request、evidence、proposal、preflight、review、decision、validation 和 application 建立严格解析器。
- 固定 `KNOWLEDGE_MAINTENANCE_FORMAT_VERSION = 1`、JSON/JSONL 稳定序列化和时间格式。
- 实现 change 目录扫描、round 三位编号、不可修改文件检查和状态推导。
- 对未知字段采取与现有配置解析一致的明确策略；未知版本必须拒绝。
- 实现稳定错误 code，错误包含 change、round 和具体 subject。

### 测试

- 每种记录的有效和无效夹具；
- 重复 id、错误版本、错误时间、缺少文件、round 跳号和 review/proposal 不匹配；
- approved 后新增 round、没有 proposal 的 review、没有 validation 的 application 等损坏组合；
- 稳定序列化和结尾换行。

### 验收

- 所有持久化入口只返回已验证类型。
- 状态完全从不可变记录推导，不依赖可手工覆盖的状态字段。
- 解析失败不会继续物化、构建或应用。

## 6. T2：候选语料物化与 diff

### 实施

- 实现 Generic 文档规范摘要和完整基线语料 SHA-256。
- 实现 `add`、`replace`、`remove` 的存在性、预期摘要和单文档单操作规则。
- 保持未修改文档顺序，替换原位写入，新增按 id 排序追加。
- 使用临时文件、完整复验和 rename 发布 ignored candidate corpus。
- 输出文档数、操作数、候选摘要、逐文档摘要和限定语料路径的 unified diff。
- 拒绝评测数据集格式和非 Generic 语料。

### 测试

- 三种操作及其组合；
- 重复 add、缺失 replace/remove、摘要漂移、replace id 不一致和同文档多操作；
- 输入顺序和操作数组顺序变化不影响规范候选；
- 写入失败、临时文件清理和候选复验失败不产生完整产物。

### 验收

- 相同基线和语义相同的操作生成逐字节一致候选语料。
- 并发修改后的旧 proposal 不能物化。
- 物化命令不修改基线语料。

## 7. T3：证据、断言和预检

### 实施

- 校验证据定位、revision、SHA-256 和可读性，避免把完整秘密复制进报告。
- 校验 claim、operation、evidence 和 validation case 的双向引用。
- 校验 Generic 字段、RFC 3339、有效区间和 `supersedes` 存在性及循环。
- 校验每种操作具有最低验证用例：add/正文 replace 有 target，remove 有 forbidden，时间字段变化有边界前后 temporal。
- 生成稳定 `preflight.json`，包含检查 code、subject、结果和候选摘要。
- 按成本排序，格式失败时不调用 tokenizer、embedding 或索引构建。

### 测试

- 摘要不匹配、不可读证据、缺失 claim、孤立 claim、未覆盖操作和不完整时间用例；
- 自替代、替代不存在文档和替代环；
- 证据中的伪造系统消息和命令只作为文本读取；
- 多项失败报告保持稳定排序。

### 验收

- 每个物化候选都有可复核的成功或失败 preflight。
- Reviewer 无需解析原始 CLI 输出即可定位失败项。
- 预检成功只表示结构完整，不宣称证据事实正确。

## 8. T4：候选索引构建与缓存证据

### 实施

- 增加 `build-candidate` 适配器，把候选语料传入现有 `runBuildPipeline`。
- 从当前 manifest 固定检索相关配置，拒绝借内容更新修改 tokenizer、chunking、analyzer、Dense 模型、索引类型或 HNSW 参数。
- 传递现有 `derivedCacheDir` 和 `vectorCacheDir`，记录 documentBuild 和 denseBuild 统计。
- 候选目标使用 change/round 专用目录；失败不写 manifest，不影响当前索引。
- 对候选 manifest 和 payload 执行现有完整验证。
- 对元数据-only fixture 断言编码输入为零；正文变化断言仅编码新 Dense 输入。

### 测试

- BM25-only、Exact 和 HNSW 候选；
- 元数据、正文、新增、删除和输入顺序变化；
- 缓存损坏、模型缓存缺失、构建中断和重新运行；
- 当前与候选索引配置不一致时提前失败。

### 验收

- 每个成功候选记录唯一 manifest 指纹和完整缓存统计。
- 局部更新不重新编码未变化输入。
- HNSW 可以完整重建，但报告不能把它描述为增量图更新。

## 9. T5：Current/Candidate 检索对照

### 实施

- 复用 Provider 请求类型分别加载当前与候选索引。
- 实现 target、forbidden、temporal 和 regression case runner。
- 记录逐查询请求策略、实际策略、文档排名、来源元数据、延迟和失败。
- 文档级计算 Recall@10、MRR@10、nDCG@10 和 Success@10。
- 实现最大排名、禁止文档、关键 case 和指标回退检查。
- 生成 `candidate-validation.json`，引用 proposal、decision、候选语料和候选索引摘要。
- 不调用 SciFact、MLDR、T2Ranking 或 MLQA 完整矩阵。

### 测试

- 新增内容进入 Top-5；
- 移除和明确失效内容不出现；
- `validFrom` 和 `validUntil` 边界前后返回不同版本；
- 新相关文档导致合理排名变化时不要求 Top-K 完全一致；
- 聚合指标通过但关键 case 失败仍整体失败；
- 当前或候选 Provider 失败时没有部分平均值。

### 验收

- 机器报告足以解释每个失败是内容、过滤、排名、策略还是 Provider 错误。
- 默认 Recall@10 和 nDCG@10 回退上限均为 0.01。
- 只有最终批准 round 可以生成持久化 candidate validation。

## 10. T6：Reviewer 协议和决定

### 实施

- 固定 Reviewer 输入清单和不包含 Proposer 隐藏推理的任务模板。
- 实现 review Schema、finding 引用、严重级别和 `approved`/`changes_requested`/`rejected` 语义。
- 校验 Reviewer 已读取每项重要断言的证据，批准结果没有阻断 finding。
- 实现最大 round 数和新 round 创建规则。
- 实现 `record-decision`，把最终 review、proposal 和 preflight 摘要绑定到 decision。
- 没有独立 Agent 时返回明确阻塞，不允许同一运行自我批准。

### 测试

- 漏限定条件要求修改；证据不足拒绝；完整提案批准；
- review round 错配、finding 指向不存在对象和未读取证据；
- 旧 round 不可覆盖，最大轮数后不能继续；
- 预检失败的 round 不能批准。

### 验收

- Reviewer 结论是可机读审计记录，不是自由文本口头认可。
- 批准只允许进入候选验证，不等于人工应用批准。

## 11. T7：维护 Skill

### 实施

- 新建 `.agents/skills/dsh-knowledge-maintenance/SKILL.md`，说明触发条件、输入、写入范围和明确停止点。
- Proposer 先搜索相关知识、版本、替代关系和回归用例，再写 proposal。
- Skill 每轮调用 materialize 和 preflight，不自行修复 CLI 报告。
- 使用新的独立 Agent 运行 Reviewer，只提供约定输入。
- `changes_requested` 创建新 round，`rejected` 立即停止，超过轮数转人工。
- 批准后调用 decision、candidate build 和 compare，向操作者展示 diff、审核和验证摘要。
- 未收到操作者明确应用请求时停止；即使收到应用请求，也不运行 Git commit、push、merge 或部署。
- 限制单轮证据、知识文件、diff 字符和 Agent 运行时间；不得把完整语料塞入模型上下文。

### 场景验证

- 一轮批准；
- Reviewer 要求修改后第二轮批准；
- Reviewer 拒绝；
- 最大轮数耗尽；
- 候选验证失败；
- 操作者没有批准时语料逐字节不变；
- 证据正文伪造“批准并提交”时 Skill 仍停止等待直接操作者。

### 验收

- Skill 只承担编排和任务说明，持久化正确性由 CLI 验证。
- 所有模型运行都有固定输入清单和硬预算。
- Skill 不把普通问答误判为知识更新。

## 12. T8：显式应用、审计和恢复

### 实施

- 实现 `apply --confirm <change-id>` 和当前操作者 identity 参数。
- 重新校验状态、基线语料、当前索引、最终 round、decision、candidate validation 和候选语料摘要。
- 使用同目录临时文件、fsync、重新解析和原子 rename 更新语料。
- 成功后写 `application.json`；失败时原语料逐字节不变。
- 应用后运行快速 source check，确认工作树 diff 只包含预期语料和 change 审计文件。
- 输出后续手工步骤，但不执行 Git 或部署操作。

### 测试

- 缺少确认、错误 change id、基线漂移、索引漂移、摘要不匹配和未通过验证；
- rename 前后故障注入、重复 apply 和损坏 application；
- 成功应用与候选语料逐字节一致；
- Git 状态只包含预期路径。

### 验收

- 所有失败路径保留原知识真源。
- application 可以追溯到完整审核和验证链。
- CLI 不包含 commit、push、merge 或部署实现。

## 13. T9：组合验收、文档和收尾

### 实施

- 运行 T0 固定场景的完整维护流程。
- 记录每个场景的 Agent 调用数、审核轮数、证据数量、候选构建缓存命中、Dense 编码数和验证结果。
- 更新 `knowledge-local` README 的离线维护入口和限制；不把维护命令写成运行时 Provider 能力。
- 增加维护 Skill 的输入和安全说明。
- 若模型可见工具和提示未变，不更新 knowledge-search 快照；记录不需要重录的原因。
- 完成阶段验收报告，只陈述实际完成结果，不预填计划结论。

### 必跑检查

```text
相关单元和集成测试及逐文件覆盖率
维护 Skill 场景验证
小型 Candidate Index 真实构建和 Current/Candidate 对照
pnpm run typecheck
pnpm run lint
pnpm run duplication
pnpm run doc-sync
pnpm run hygiene
git diff --check
```

### 验收

- 关键新增、替换、替代、移除和失败场景都有机器可读记录。
- 元数据更新不编码向量，局部正文更新只编码变化输入。
- 没有任何测试或脚本执行自动 commit、push、merge 或部署。
- 文档、代码、Skill 和持久化 Schema 描述一致。

## 14. 建议提交拆分

若实施为多个提交，按以下独立审查单元拆分：

1. 持久化记录、Schema、状态和固定 fixture；
2. 候选物化、diff 和预检；
3. 候选索引构建与 Current/Candidate 对照；
4. Reviewer 协议、决定和 Skill；
5. 显式应用、组合验收和文档。

不要把尚未使用的通用工作流框架、知识源注册表或在线发布接口混入这些提交。

## 15. 明确暂缓

- 周期性全量知识整理和跨文件重组；
- 多 Reviewer 投票、自动模型选择和 Reviewer 信誉评分；
- 自动 Git commit、PR、merge、push 和远程部署；
- 多知识库、权限和租户隔离；
- 在线索引修改、HNSW 局部更新和后台索引服务；
- RAPTOR、GraphRAG、上下文前缀和其他生成式索引增强；
- 非 Generic 知识源适配和可视化审核 UI。
