---
description: "Experimental local-index provider for ctx.knowledge backed by SQLite FTS5, BGE-M3 ONNX, and USearch HNSW."
kind: "package-reference"
---

# @deepseek-ai/dsh-knowledge-local

English | [中文](README.zh.md)

## Summary

Experimental local-index provider for [`ctx.knowledge`](../knowledge/README.md). It converts a Generic JSONL corpus into a validated immutable index and serves BM25, Dense, Hybrid, and optional cross-encoder reranked retrieval locally using Node.js SQLite FTS5, fixed-revision ONNX models, and USearch HNSW without a remote vector database.

## Table of Contents

- [Quick start](#quick-start)
- [Runtime behavior](#runtime-behavior)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

<a id="quick-start"></a>
## Quick start

### 1. Prepare local models

The provider never downloads missing models during index construction or runtime search. Populate the explicit model cache once before building indexes or serving Dense/reranked retrieval:

```sh
dsh-knowledge prepare-models \
  --model-cache-dir ./model-cache \
  --include-reranker
```

Pass `--tokenizer-only` when you only need BM25 indexing (which still uses the cached tokenizer for deterministic chunk boundaries). The Dense and reranker q8 weights are each larger than 500 MiB.

### 2. Create a Generic JSONL corpus

Each non-blank line is one JSON object with required `id` and `text`, plus optional `title`, `source`, `sourceVersion`, `validFrom`, `validUntil` (explicit-timezone RFC 3339 instants), and `supersedes`:

```json
{"id":"policy-v1","title":"Refund policy","text":"Refund requests are accepted within 30 days.","source":"handbook","sourceVersion":"1"}
{"id":"support-v1","title":"Support hours","text":"Support is available from 09:00 to 18:00 UTC.","source":"handbook","sourceVersion":"1"}
```

### 3. Build and verify an index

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

Use `--components bm25,dense` (and optional `--vector-cache-dir`) to include Dense embeddings. `--dense-index auto` retains Exact vectors when `chunkCount × dimensions` is at most `50,000,000` and otherwise retains HNSW (`dense.usearch`). The output directory must be absent or empty, and `manifest.json` is written last after all payloads are complete.

### 4. Mount the provider

A BM25-only deployment needs no runtime model cache:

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

Retrieval mode (`defaultRetrieval`: `auto` | `bm25` | `dense` | `hybrid`), Dense index choice (`defaultDenseIndex`: `auto` | `exact` | `hnsw`), and reranking (`defaultRerank`: `auto` | `on` | `off`, governed by `adaptiveRerankMinScoreGapRatio`) are deployment-owned configuration. `defaultRetrieval: auto` routes URL-, path-, code-, hexadecimal-, and long-number-like queries to BM25 and other queries to Dense within `allowedRetrieval`.

<a id="runtime-behavior"></a>
## Runtime behavior

Runtime opens `knowledge.sqlite` read-only, validates schema and document metadata in streaming order, and optionally recomputes all payload SHA-256 digests when `verifyPayloadHashes: true`. Exact vectors and the HNSW graph load lazily on first use. When no document declares `validFrom` or `validUntil`, validity filtering is skipped completely; when bounds are present, BM25 filters inside SQL, HNSW checks candidate ordinals on demand, and Exact applies a prepared eligibility mask. Adjacent same-document chunks (`adjacentChunkCount: 1`) trim overlap only when token spans actually overlap. Teardown aborts in-flight searches, drains active model inference, disposes loaded ONNX sessions, and closes SQLite.

<a id="model-experience"></a>
## Model Experience

Indirectly, through knowledge Consumers that expose ranked titles, section paths, source labels, source versions, validity, replacement relations, matched chunks, and adjacent context while keeping provider scores, retrieval-algorithm labels, model paths, cache paths, and tuning parameters out of model-visible results.

#### KV Cache effect

The provider has no direct prompt-cache effect. A Consumer owns any stable tool instructions and appends retrieved evidence after the reusable request prefix.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Model preparation is explicit and local-only; missing weights fail instead of downloading at runtime.
- BGE-M3 and the cross-encoder reranker each require more than 500 MiB of storage, and CPU reranking adds substantial latency.
- Indexes are immutable; document and vector caches avoid recomputation, while SQLite, Exact ordering, and HNSW graphs are rebuilt for each new index.
- `mixed-zh-en-v1` is deterministic and dictionary-free; it indexes Latin words, digits, underscores, and Han unigrams/bigrams without stemming, synonyms, or Chinese word segmentation, and ignores non-Latin/non-Han scripts.
- Automatic routing and adaptive reranking are deterministic heuristics, not learned policies.
- One provider instance serves one immutable index; multi-tenant authorization and multi-corpus routing are outside this package.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Maintainer details — click to expand</summary>

`tests/` covers index construction, document/vector caches, SQLite validity filtering, adjacent-chunk overlap handling, ONNX/reranker adapters, quiescent teardown, and the `dsh-knowledge` CLI (`prepare-models`, `index`, `verify`).

</details>
