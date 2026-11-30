# Agent Note: Local read-only RAG retrieval seam

Status: implemented

English | [中文](2026-09-04-local-rag-retrieval.zh.md)

## Problem

DeepSeek Harness needed a provider-neutral way for an agent to retrieve grounded evidence from a developer-supplied local knowledge corpus without coupling retrieval algorithms to `agent-loop` or leaking algorithm and index-structure controls into the model's tool schema.

## Decision

The experimental capability is split into three complete seam roles under `packages/experimental/`, named without the legacy `experimental-` npm prefix per the repository policy:

- `@deepseek-ai/dsh-knowledge` defines the provider-neutral `ctx.knowledge` service, branded `KnowledgeDocumentId` and `KnowledgeChunkId`, source version/validity metadata, `KnowledgeSearchRequest(query, maxResults, asOf?)`, `KnowledgeSearchResult(hits)`, and stable `KnowledgeError` codes (`KNOWLEDGE_INVALID_REQUEST`, `KNOWLEDGE_CANCELLED`, `KNOWLEDGE_SEARCH_FAILED`). Retrieval algorithms, index layouts, and reranking controls stay outside the abstract service definition.
- `@deepseek-ai/dsh-knowledge-local` provides `ctx.knowledge` from one immutable local index (`knowledge.sqlite`, optional `dense.f32le` / `dense.usearch`, and `manifest.json` written last). It supports SQLite FTS5 BM25 (`english-v1` and `mixed-zh-en-v1`), exact float32 Dense scan with fixed-revision BGE-M3, USearch HNSW (`expansionSearch=1024`), Reciprocal Rank Fusion Hybrid mode, and optional BGE cross-encoder reranking (`off`, `on`, or score-gap `auto`), all configured exclusively by deployment `Config`. Automatic routing sends exact identifiers (URLs, paths, code tokens, hex/long numeric IDs) to BM25 and other queries to Dense within `allowedRetrieval`. Validity filtering (`validFrom <= asOf < validUntil`) skips full-table scans when no document carries time bounds, filters BM25 in SQL, checks HNSW candidates on demand, and applies a prepared mask only for bounded Exact scans. Adjacent same-document chunk expansion trims overlap only when token spans genuinely overlap (`previous.endToken > current.startToken`), preserving boundary characters on non-overlapping cuts. Reranking scores `retrievalText(title, sectionPath, text)` consistently with BM25 and Dense. Teardown aborts in-flight searches and drains active model inference before disposing ONNX sessions and closing SQLite.
- `@deepseek-ai/dsh-tool-knowledge` consumes `ctx.knowledge` via `knowledge_search(query, asOf?)`. It exposes only task-level parameters to the model, strictly enforces `hitMaxChars` on the rendered untrusted-data block (including per-line `| ` prefixes), enforces per-call and per-turn output and search-count budgets using `ctx.agents.turnBoundaryOf()`, deduplicates normalized `(query, asOf)` pairs per turn, and assigns turn-local `K<n>` citations.

Offline preparation and indexing are owned by the focused `dsh-knowledge` CLI with three commands: `prepare-models` (populates the explicit Transformers.js model cache without downloading benchmark datasets), `index` (streams Generic JSONL with optional content-addressed document-derivation and vector SQLite caches), and `verify` (recomputes and verifies every payload SHA-256). Academic benchmark suites, rejected LLM contextual-prefix experiments, and offline corpus-maintenance workflows are kept outside this capability.

## Alternatives considered

**Expose `bm25`/`dense`/`hybrid`/`exact`/`hnsw`/`rerank` in `ctx.knowledge` and `knowledge_search`.** Rejected: algorithm names and index layouts are local-provider implementation details, not task-level model concepts or universal service semantics across future remote vector backends.

**Bundle academic benchmark suites, rejected contextual-prefix experiments, or an offline corpus-maintenance approval workflow inside `knowledge-local`.** Rejected: they expand the package by an order of magnitude, introduce unused dependencies (`fflate`, `hyparquet`), and couple unrelated workflows to the read-only retrieval provider.

**Download models on startup or filter validity only after retrieval.** Rejected: runtime startup must remain offline and reproducible, and post-retrieval validity filtering would let expired documents crowd out valid candidates.

## Consequences

Deployments gain a compact, self-contained local RAG seam whose runtime surface, tool contract, and CLI stay focused on immutable indexing and bounded read-only retrieval. Multi-corpus routing, incremental in-place index patching, and offline corpus-approval workflows remain separate concerns for dedicated packages if needed later.
