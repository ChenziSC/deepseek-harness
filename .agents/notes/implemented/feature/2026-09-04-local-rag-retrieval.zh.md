# Agent Note：本地只读 RAG 检索 seam

Status: implemented

[English](2026-09-04-local-rag-retrieval.md) | 中文

## 问题

DeepSeek Harness 需要一种与提供方无关的方式，让 agent 从开发者提供的本地知识语料中检索有据可查的证据，同时不把检索算法耦合进 `agent-loop`，也不把算法与索引结构控制泄漏到模型工具 schema 中。

## 决策

该实验能力按仓库实验包策略拆分为 `packages/experimental/` 下的完整三角色 seam，且不带历史 `experimental-` npm 前缀：

- `@deepseek-ai/dsh-knowledge` 定义与提供方无关的 `ctx.knowledge` 服务、品牌化 `KnowledgeDocumentId` 与 `KnowledgeChunkId`、来源版本/有效期元数据、`KnowledgeSearchRequest(query, maxResults, asOf?)`、`KnowledgeSearchResult(hits)` 以及稳定的 `KnowledgeError` 错误码（`KNOWLEDGE_INVALID_REQUEST`、`KNOWLEDGE_CANCELLED`、`KNOWLEDGE_SEARCH_FAILED`）。检索算法、索引结构和重排序控制保留在抽象服务定义之外。
- `@deepseek-ai/dsh-knowledge-local` 基于单个不可变本地索引（`knowledge.sqlite`、可选 `dense.f32le` / `dense.usearch` 以及最后落盘的 `manifest.json`）提供 `ctx.knowledge`。它支持 SQLite FTS5 BM25（`english-v1` 和 `mixed-zh-en-v1`）、固定版本 BGE-M3 Exact float32 Dense 扫描、USearch HNSW（`expansionSearch=1024`）、Reciprocal Rank Fusion Hybrid 融合以及可选 BGE 跨编码器重排（`off`、`on` 或基于分数间隔的 `auto`），全部仅由部署 `Config` 控制。自动路由在 `allowedRetrieval` 范围内将精确标识符（URL、路径、代码词、十六进制和长数字）路由到 BM25，其余查询路由到 Dense。有效期过滤（`validFrom <= asOf < validUntil`）在索引无时间边界时完全跳过全表扫描，BM25 在 SQL 内过滤，HNSW 按候选项按需校验，Exact 仅在存在时间边界时使用预编译语句构建有效掩码。相邻同文档分片扩展仅在 token 区间真实重叠（`previous.endToken > current.startToken`）时裁剪重叠文本，避免破坏非重叠切分的边界字符。重排序与 BM25、Dense 共享 `retrievalText(title, sectionPath, text)`。卸载时会中止在途查询并等待活跃模型推理完成，再释放 ONNX 会话与关闭 SQLite。
- `@deepseek-ai/dsh-tool-knowledge` 通过 `knowledge_search(query, asOf?)` 消费 `ctx.knowledge`。它只向模型暴露面向任务的参数，按包含逐行 `| ` 前缀的完整渲染结果严格执行 `hitMaxChars`，基于 `ctx.agents.turnBoundaryOf()` 执行单次与单轮输出和查询次数预算，按规范化 `(query, asOf)` 去重，并分配轮次内唯一的 `K<n>` 引用编号。

离线模型准备与建库由聚焦的 `dsh-knowledge` CLI 负责，仅保留三个命令：`prepare-models`（直接填充显式 Transformers.js 模型缓存，无需下载学术数据集）、`index`（流式读取 Generic JSONL，支持可选的内容寻址文档派生缓存和向量 SQLite 缓存）与 `verify`（重算并校验全部载荷 SHA-256）。学术评测套件、已否决的 LLM 上下文前缀实验和离线语料维护审批流均不放入本能力包内。

## 考虑过的替代方案

**在 `ctx.knowledge` 和 `knowledge_search` 中暴露 `bm25`/`dense`/`hybrid`/`exact`/`hnsw`/`rerank`。** 拒绝：算法名称与索引结构属于本地提供方的实现细节，不是面向任务的模型概念，也不适用于未来接入的远程向量后端。

**把学术评测套件、已否决的上下文前缀实验或离线语料审批工作流打包进 `knowledge-local`。** 拒绝：这会让包体膨胀一个数量级，引入多余依赖（`fflate`、`hyparquet`），并把无关流程与只读检索提供方强耦合。

**启动时自动下载模型，或仅在召回之后过滤有效期。** 拒绝：运行时启动必须保持离线与可复现，而召回后过滤会让过期文档挤占有效候选名额。

## 影响

部署方获得了一套紧凑、自包含的本地 RAG seam，运行时接口、工具契约和 CLI 均聚焦于不可变建库与有界只读检索。多知识库路由、原地增量索引更新和离线知识审批流若未来需要，应作为独立包分别演进。
