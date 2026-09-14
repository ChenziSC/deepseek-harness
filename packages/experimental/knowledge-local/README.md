# DSH Local Knowledge

English | [中文](README.zh.md)

`@deepseek-ai/dsh-experimental-knowledge-local` is an experimental local Retrieval-Augmented Generation provider for the DSH `ctx.knowledge` capability. It converts a JSONL corpus into a validated immutable index, serves BM25, Dense, or Hybrid retrieval without a remote vector database, and provides an auditable offline workflow for reviewing knowledge changes before they modify the source corpus.

## What it solves

The plugin is intended for teams that need reproducible local retrieval rather than a hosted knowledge service:

- build an immutable index whose corpus, models, algorithms, and payload hashes are recorded;
- serve lexical, semantic, or fused retrieval through one provider-neutral search API;
- keep model weights, indexes, document caches, and vector caches on local storage;
- filter documents by an explicit query time;
- review and validate knowledge changes against the current index before applying them;
- reuse unchanged document derivations and Dense vectors during repeated builds.

It is a good fit for local agents, offline evaluation, Git-managed knowledge bases, and deployments that can prepare models and indexes before startup. It is not a document-management system, a hosted multi-tenant vector service, or an automatic publishing pipeline.

## Documentation

| Document | Contents |
| --- | --- |
| [Technical architecture](docs/architecture.md) | Components, index format, build pipeline, retrieval algorithms, integrity and performance behavior |
| [Auditable knowledge maintenance](docs/knowledge-maintenance.md) | Proposer/Reviewer workflow, durable records, candidate validation, application and recovery |
| [Integration and configuration](docs/configuration.md) | Runtime configuration, request fields, corpus schema, CLI flags and defaults |

## Installation

A standalone npm release has not been published yet. In a standalone source checkout, install dependencies and build the package before using its two executables:

```sh
pnpm install
pnpm build
node ./lib/bin.js --help
node ./lib/maintenance-bin.js --help
```

After an npm release is available, the intended installation interface is:

```sh
pnpm add @deepseek-ai/dsh-experimental-knowledge-local
pnpm exec dsh-knowledge --help
```

The runtime requires Node.js `^22.19` or `>=24` because the index uses the built-in SQLite API.

## Quick start

### 1. Prepare the fixed local model cache

The plugin never downloads a missing model during index construction or runtime search. The SciFact preparation command is the current packaged way to populate the fixed BGE-M3 tokenizer, embedding model, and reranker revisions. It also downloads the public SciFact benchmark into the selected data directory.

```sh
dsh-knowledge prepare scifact \
  --data-dir ./.cache/scifact \
  --model-cache-dir ./model-cache
```

The Dense and reranker q8 weights are each larger than 500 MiB. A BM25-only runtime does not load those weights, although index construction still uses the cached tokenizer for deterministic chunk boundaries.

### 2. Create a corpus

The generic corpus format is one JSON object per line:

```json
{"id":"policy-v1","title":"Refund policy","text":"Refund requests are accepted within 30 days.","source":"handbook","sourceVersion":"1"}
{"id":"support-v1","title":"Support hours","text":"Support is available from 09:00 to 18:00 UTC.","source":"handbook","sourceVersion":"1"}
```

### 3. Build and verify a BM25 index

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

The output directory must be absent or empty. The builder writes `manifest.json` only after every payload is complete.

### 4. Load the provider and query it

A minimal BM25-only DSH configuration disables Dense retrieval and reranking, so runtime startup does not require a model cache:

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

Consumers call the provider-neutral service:

```js
const result = await ctx.knowledge.search({
  query: 'How long is the refund window?',
  maxResults: 3,
})
```

The result contains ranked document and chunk identifiers, matched text, optional title and source metadata, adjacent context, and the strategy that actually ran. A model-facing agent normally accesses this provider through a separate DSH knowledge-tool Consumer.

## Index construction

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

Use `--components bm25,dense` to add Dense retrieval. `--dense-index auto` retains Exact vectors when `chunkCount × dimensions` is at most `50,000,000` and otherwise retains HNSW. `--dense-index both` retains both payloads. Document and vector caches reduce repeated computation, but every target index remains a complete immutable SQLite and vector artifact.

See [Technical architecture](docs/architecture.md#index-construction) and the complete [index command reference](docs/configuration.md#dsh-knowledge-index).

## Query flow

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

`retrieval: auto` routes URL-, path-, code-, hexadecimal-, and long-number-like queries to BM25 and other queries to Dense. Hybrid is explicit. `asOf` applies document validity filtering before the final candidate limit. The provider rejects a request that selects a deployment-disabled strategy or asks for more results than `candidateCount`.

## Auditable knowledge updates

Knowledge maintenance is offline and operator-initiated. It does not expose a runtime write tool and does not commit, push, deploy, or switch a live index.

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

The candidate build reuses configured document and vector caches. Metadata-only changes encode no new vectors; text changes encode only Dense cache misses. Validation runs targeted, forbidden-document, temporal, and regression queries against both indexes. Application requires matching corpus, index, proposal, review, candidate, and comparison digests plus an exact operator confirmation.

See [Auditable knowledge maintenance](docs/knowledge-maintenance.md) for workspace layout and the complete command sequence.

## Experimental status

The implementation has keyless unit coverage and has been exercised with SciFact, MLDR English, MLDR Chinese, T2Ranking, and MLQA English-Chinese retrieval sets. Real Current/Candidate regression runs covered BM25, Dense Exact, and Hybrid retrieval. These results validate the tested configurations; they do not establish general-domain retrieval quality.

The package remains experimental because its DSH knowledge capability dependency is not a stable published interface, its index format intentionally rejects older versions, and large-corpus resource behavior still depends on local CPU, memory, and storage characteristics.

## Data and security

Indexes, model caches, benchmark datasets, generated candidates, evaluation reports, and vector caches must remain outside source control. Public datasets and model weights retain their own licenses and are not distributed with this package. Retrieved document text is untrusted data; the Consumer that places it into a model request must preserve that distinction and enforce its own output limits and authorization policy.

## License

MIT. Model weights and benchmark datasets are licensed separately by their respective publishers.

## Model Experience

Indirectly, through knowledge Consumers that expose ranked titles, section paths, source labels, source versions, validity, replacement relations, matched chunks, and adjacent context while keeping provider scores, model paths, cache paths, and tuning parameters out of model-visible results.

#### KV Cache effect

The provider has no direct prompt-cache effect. A Consumer owns any stable tool instructions and appends retrieved evidence after the reusable request prefix.

## Known Limitations and Deferred Work

- Model preparation is explicit and local-only; missing weights fail instead of downloading at runtime.
- BGE-M3 and the reranker each require more than 500 MiB of model storage, and CPU reranking can be slow.
- Final SQLite, Exact ordering, and HNSW graphs are rebuilt for every candidate; caches reuse derivations and vectors rather than patching the published index in place.
- HNSW is approximate and can perform additional searches when validity filtering removes nearby vectors.
- The mixed Chinese-English analyzer is deterministic and dictionary-free; it has no stemming, synonyms, learned sparse retrieval, or Chinese word segmentation.
- Automatic routing and adaptive reranking are deterministic heuristics, not learned policies.
- Only one immutable index is loaded by one provider instance. Multi-tenant authorization and multi-knowledge-base routing are outside this plugin.
- The maintenance workflow supports one Git-backed Generic JSONL corpus and requires external Proposer/Reviewer orchestration.
- Contextual-prefix generation remains an offline experiment and cannot feed the production index command.
