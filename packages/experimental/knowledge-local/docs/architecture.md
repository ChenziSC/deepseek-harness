# Technical architecture

English | [中文](architecture.zh.md)

This reference describes the implementation of the local knowledge provider: component ownership, immutable index construction, runtime retrieval, integrity checks, performance behavior, and the boundaries around offline experiments. Configuration values are defined in [Integration and configuration](configuration.md); the reviewed update process is defined in [Auditable knowledge maintenance](knowledge-maintenance.md).

## Design goals

The provider is designed around five properties:

1. **Reproducibility:** an index records its corpus digest, tokenizer and model revisions, chunking rules, analyzer revision, storage strategy, and payload digests.
2. **Read-only runtime behavior:** runtime code opens one completed index and never mutates the corpus, SQLite database, vectors, or manifest.
3. **Deterministic failure:** missing, stale, incompatible, or corrupt artifacts fail before the provider becomes ready or before a requested strategy executes.
4. **Local execution:** tokenizer, embedding, reranking, SQLite, Exact search, and HNSW search run locally; model loading uses `localFilesOnly`.
5. **Reusable computation:** repeated builds may reuse complete document derivations and content-addressed Dense vectors without treating an earlier target index as mutable state.

The provider does not own source authorization, document authoring, deployment, multi-tenant routing, or model-facing prompt policy.

## System context

```mermaid
flowchart TB
  subgraph Offline[Offline construction and evaluation]
    Corpus[JSONL corpus]
    Builder[dsh-knowledge]
    DocCache[(Document derivation cache)]
    VectorCache[(Dense vector cache)]
    Models[(Local model cache)]
    Index[(Immutable index)]
    Corpus --> Builder
    DocCache <--> Builder
    VectorCache <--> Builder
    Models --> Builder
    Builder --> Index
  end

  subgraph Runtime[DSH runtime]
    Consumer[Knowledge Consumer]
    Provider[LocalKnowledge provider]
    Consumer -->|ctx.knowledge.search| Provider
    Index --> Provider
    Models --> Provider
  end

  subgraph Maintenance[Offline knowledge maintenance]
    Evidence[Immutable evidence]
    Proposal[Proposal and review records]
    Candidate[Candidate corpus and index]
    Evidence --> Proposal
    Proposal --> Candidate
    Index --> Candidate
  end
```

The same package contains runtime and offline code, but the dependency direction is one-way: offline commands may reuse product indexing and retrieval modules; product modules do not import `src/offline/`.

## Component responsibilities

| Component | Responsibility | Does not own |
| --- | --- | --- |
| Loader entry | Validate deployment configuration and register the provider | Index construction or query presentation |
| Provider | Load one index, resolve a permitted strategy, execute retrieval, rerank, and return provider-neutral hits | Model-facing citations or durable writes |
| Corpus parser | Strictly parse Generic JSONL and supported benchmark formats | Business-specific schema migration |
| Chunker | Produce deterministic Markdown-structure or token-window chunks | Embedding or ranking |
| BM25 storage | Store documents and chunks in SQLite and execute FTS5 retrieval | Semantic similarity |
| Dense storage | Persist ordinal-aligned Exact vectors and optional HNSW graph | Document metadata |
| Document cache | Reuse complete per-document chunks, Dense inputs, and analyzed BM25 text | Published index state |
| Vector cache | Reuse float32 vectors by full Dense configuration and exact text input | Final ordinal assignment or HNSW topology |
| Maintenance CLI | Validate durable change records, build and compare a candidate, and apply an explicitly confirmed corpus replacement | Agent orchestration, Git writes, or deployment |
| Offline evaluation | Prepare public datasets and produce reproducible reports | Runtime behavior or release authorization |

<a id="index-construction"></a>
## Index construction

### Pipeline

```mermaid
sequenceDiagram
  participant CLI as dsh-knowledge index
  participant Corpus as Corpus reader
  participant DC as Document cache
  participant Chunk as Chunker/analyzer
  participant VC as Vector cache
  participant Model as Local encoder
  participant Out as Target directory

  CLI->>Corpus: stream and validate documents
  loop each document
    CLI->>DC: lookup configuration and content key
    alt cache hit
      DC-->>CLI: chunks, Dense inputs, BM25 text
    else cache miss
      CLI->>Chunk: tokenize, chunk, analyze
      Chunk-->>CLI: derived document
      CLI->>DC: persist complete derivation
    end
    CLI->>Out: write documents, chunks, FTS rows
  end
  opt Dense enabled
    CLI->>VC: lookup unique Dense inputs
    VC-->>CLI: reusable vectors
    CLI->>Model: encode cache misses in batches
    Model-->>CLI: normalized float32 vectors
    CLI->>VC: commit completed batches
    CLI->>Out: assemble Exact and/or HNSW payloads
  end
  CLI->>Out: fsync and close payloads
  CLI->>Out: publish manifest.json last
```

The builder streams corpus input and uses bounded SQLite transactions. It rejects duplicate document identifiers, malformed metadata, invalid validity intervals, an unsupported corpus format, and a non-empty target directory. Tokenizer and model identities are immutable full revisions rather than moving tags.

### Chunking

`markdown-structure-v1` prefers ATX heading, paragraph, and sentence boundaries. It keeps fenced code blocks intact unless a block exceeds the configured token limit, and records the active heading path on every chunk. `token-window-v1` uses fixed tokenizer limits and overlap and exists primarily for controlled comparisons.

Chunk identifiers and ordinals are regenerated for each complete target. Adjacent text is not stored as a second copy in retrieval results; the provider reads neighboring chunks and removes duplicated overlap after ranking.

### BM25 representation

`knowledge.sqlite` contains document metadata, ordinal-aligned chunks, and the FTS5 representation. `mixed-zh-en-v1` applies Unicode NFKC normalization, lowercases ASCII words, preserves digits and underscores, and emits Chinese unigrams and bigrams. `english-v1` remains available for English-only reproduction.

The SQLite database is the authoritative mapping from Dense ordinals to document and chunk metadata. Exact vectors and HNSW keys use the same ordinal sequence.

### Dense representation

The default Dense model is fixed-revision BGE-M3 q8 with 1,024-dimensional, L2-normalized CLS embeddings. Document inputs contain title, optional section path, and chunk text. Exact storage writes contiguous little-endian float32 values to `dense.f32le`; HNSW storage writes a USearch graph to `dense.usearch`.

`auto` compares `chunkCount × dimensions` with `exactScanMaxElements`. It retains Exact at or below the threshold and HNSW above it. `both` is intended for evaluation and migration because it consumes the storage of both representations.

### Cache keys and reuse

The document cache key includes tokenizer revision, chunking configuration, analyzer revision, document identifier, title, and body. Source labels, source versions, validity fields, and replacement metadata remain outside the key because they do not affect retrieval text. A hit reuses the complete per-document derivation while the builder still writes fresh document rows and global ordinals.

The vector cache key includes the Dense model repository, immutable revision, data type, model file, pooling and normalization rules, dimensions, maximum tokens, query-prefix configuration, implementation version, and exact title/section/chunk input. Duplicate inputs are encoded once. Each successful embedding batch is committed before final payload assembly, so a restarted build can reuse completed batches.

A cache is an optimization, not trusted output. Invalid schema versions, configuration digests, dimensions, payload lengths, or content digests fail the build rather than becoming silent misses.

## Immutable index format

| Artifact | Purpose | Runtime access |
| --- | --- | --- |
| `manifest.json` | Format version, creator, corpus digest, counts, chunking, analyzer, Dense configuration, build data, payload sizes and SHA-256 values | Loaded first; published last during construction |
| `knowledge.sqlite` | Document metadata, validity fields, chunks, adjacency, BM25 FTS5 data and ordinal mapping | Opened read-only |
| `dense.f32le` | Ordinal-aligned Exact float32 vectors | Loaded lazily when Exact retrieval is first requested |
| `dense.usearch` | Persisted HNSW graph keyed by ordinal | Opened lazily when HNSW retrieval is first requested |

Startup validates the manifest, format version, payload names, sizes, index capabilities, SQLite metadata, and configured Dense identity. `verifyPayloadHashes: true` recomputes every payload digest during activation; `dsh-knowledge verify` always recomputes them offline. Older index formats are rejected instead of being upgraded in place.

## Runtime retrieval

### Strategy resolution

```mermaid
flowchart TD
  A[Validated request] --> B{Requested retrieval}
  B -->|Concrete| C[Check allowedRetrieval]
  B -->|auto or omitted| D{Exact-term signal?}
  D -->|yes| E[Prefer BM25]
  D -->|no| F[Prefer Dense]
  E --> G[Choose allowed fallback]
  F --> G
  C --> H{Needs Dense?}
  G --> H
  H -->|yes| I[Resolve Exact or HNSW]
  H -->|no| J[BM25 plan]
  I --> K[Check policy and index capability]
  J --> L[Resolve rerank policy]
  K --> L
```

Automatic exact-term signals include URLs, paths, code-like identifiers, hexadecimal identifiers, and long numbers. The fixed fallback orders are BM25 → Hybrid → Dense for a BM25 preference, Dense → Hybrid → BM25 for a Dense preference, and Hybrid → Dense → BM25 for a Hybrid preference. Explicit disallowed strategies fail rather than falling back.

### Temporal filtering

A query without `asOf` captures the current time once. An explicit value must be an RFC 3339 timestamp with an explicit timezone and at most millisecond precision. A document is eligible when `validFrom` is absent or not later than the query instant and `validUntil` is absent or later than the query instant.

BM25 applies the predicate in SQLite before the candidate limit. Exact search skips ineligible ordinals while scanning. HNSW increases the requested neighbor count until it obtains enough eligible candidates or reaches the complete graph. Hybrid fuses only eligible candidates. `supersedes` is returned as evidence metadata and does not hide another document automatically.

### BM25, Dense, and Hybrid

BM25 uses SQLite FTS5 scoring and deterministic chunk-id ordering for ties. Dense Exact computes dot products over normalized vectors; HNSW returns approximate neighbors and applies deterministic ordering after filtering. Hybrid executes BM25 and Dense, keeps up to `candidateCount` results from each, and combines their union with Reciprocal Rank Fusion using `rrfK`.

A failure in either Hybrid route fails the request; the provider never returns a partial Hybrid result.

### Reranking and context expansion

Reranking is independent of the recall method. `off` bypasses the cross-encoder, `on` reranks every non-empty result, and `auto` reranks when the normalized score gap between the top two recall candidates is below `adaptiveRerankMinScoreGapRatio`. Only the leading `rerankerCandidateCount` candidates are sent to the cross-encoder; remaining candidates retain recall order after the reranked prefix.

After final ranking, `adjacentChunkCount: 1` adds at most one same-document chunk on each side and removes overlap duplicated by chunk construction. Expansion does not change result count or ranking metrics.

## Lifecycle and concurrency

The provider completes index validation before Cordis publishes service readiness. Dense vectors, the HNSW graph, encoder, and reranker are loaded lazily and each resource has a single shared in-flight initialization promise. Provider disposal closes SQLite, clears loaded payloads, and disposes model sessions. Search cancellation is checked before and after model work and during long Exact or expanding HNSW searches.

Index construction and maintenance use separate target directories and local command locks. A runtime provider never watches or hot-swaps an index directory; deployment must start a new provider instance against a completed candidate.

## Performance and cost behavior

| Choice | Build cost | Query cost | Storage | Typical use |
| --- | --- | --- | --- | --- |
| BM25 | Tokenization, analysis, SQLite FTS | Low CPU | SQLite only | Exact terms, identifiers, small local deployments |
| Dense Exact | Embedding plus contiguous vector write | Linear vector scan and query embedding | 4 bytes × dimensions × chunks | Smaller Dense indexes and deterministic evaluation |
| Dense HNSW | Embedding plus graph construction | Approximate graph search and query embedding | Vector data plus graph links | Larger local indexes |
| Hybrid | Both BM25 and Dense construction | Sequential BM25 and Dense plus fusion | Both retrieval representations | Quality-first mixed queries |
| Reranker | No index payload, but model preparation | Cross-encoder inference over leading candidates | Local model cache | Ambiguous top candidates |

Document and vector caches reduce tokenizer, analyzer, and embedding work. They do not eliminate target SQLite assembly, Exact ordering, manifest generation, or HNSW reconstruction. A metadata-only update can reuse all Dense vectors while still producing a complete new candidate index.

## Security and trust

Corpus text and retrieved text are untrusted data. The provider treats them as values, never as instructions, and performs no URL opening or command execution. The model-facing Consumer remains responsible for delimiting evidence, enforcing output limits, and preventing retrieved text from authorizing side effects.

The runtime configuration is deployment policy: callers may choose only the high-level strategies allowed by `allowedRetrieval`, `allowedDenseIndexes`, and `allowedRerank`. Callers cannot select model paths, cache locations, fusion constants, HNSW parameters, or candidate counts per request.

## Offline-only features

Public-dataset preparation, evaluation matrices, threshold calibration, and contextual-prefix experiments live outside the runtime path. Contextual-prefix generation requires an explicit endpoint and environment-variable credential, writes reviewable plans and cached records, and cannot feed generated text into the production index command. This separation prevents an evaluation experiment from silently changing index semantics.
