# Auditable knowledge maintenance

English | [中文](knowledge-maintenance.zh.md)

This reference defines the offline workflow used to turn evidence into a reviewed Generic JSONL corpus change. The workflow separates agent judgment from deterministic state transitions: Proposer and Reviewer agents produce bounded records, while `dsh-knowledge-maintenance` validates digests, materializes the candidate, builds an immutable index, compares retrieval behavior, and applies only an explicitly confirmed source change.

## Scope and guarantees

The workflow operates on one Git-backed workspace containing one Generic JSONL corpus and one current immutable index. It provides:

- immutable request, evidence, proposal, preflight, review, decision, candidate-validation, and application records;
- operations bound to the exact baseline corpus and expected document digests;
- an independent Reviewer that receives evidence and the source diff, not the Proposer's hidden reasoning;
- candidate construction with document and vector cache reuse;
- Current/Candidate retrieval comparison before source mutation;
- explicit operator confirmation and digest revalidation at application time;
- recovery from interruption after the corpus rename but before the final application record is written.

It does not create evidence, decide whether a claim is true, commit or push Git changes, deploy or switch an index, authorize a user, or expose a runtime knowledge-write tool.

## Actors

| Actor | Responsibility | Prohibited shortcut |
| --- | --- | --- |
| Operator | Select evidence, initiate the change, inspect reports, provide final confirmation, and publish through the repository's normal process | Treat Reviewer approval as deployment authorization |
| Proposer | Produce evidence-backed claims, atomic add/replace/remove operations, and validation cases | Approve its own proposal or modify the corpus directly |
| Deterministic CLI | Validate records, hashes, paths, state transitions, materialization, index construction, comparison, and application preconditions | Interpret prose as approval or invent missing evidence |
| Reviewer | Inspect raw evidence, proposal, and materialized diff and return `approved`, `changes_requested`, or `rejected` | Receive hidden Proposer reasoning or edit durable records in place |
| Existing repository workflow | Review, commit, merge, publish, deploy, and switch the runtime index after application | Delegate source-control authority to the maintenance CLI |

## Workspace layout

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

`.knowledge-maintenance/` contains durable audit records intended for review and version control. `cacheRoot` contains rebuildable, ignored artifacts and the per-change command lock. Evidence bytes may be stored elsewhere in the workspace, but every evidence record binds a locator to a SHA-256 digest.

## State flow

```mermaid
stateDiagram-v2
  [*] --> Requested: create
  Requested --> Proposed: proposal and validation cases written
  Proposed --> PreflightPassed: materialize and preflight
  PreflightPassed --> ChangesRequested: review changes_requested
  ChangesRequested --> Proposed: next immutable round
  PreflightPassed --> Rejected: review rejected and record-decision
  PreflightPassed --> Approved: review approved and record-decision
  Approved --> CandidateBuilt: build-candidate
  CandidateBuilt --> ReadyToApply: compare passes
  CandidateBuilt --> ValidationFailed: compare fails
  ReadyToApply --> Applied: apply with exact confirmation
  Rejected --> [*]
  ValidationFailed --> [*]
  Applied --> [*]
```

Each round is append-only. A review requesting changes requires a new numbered round; existing proposal, preflight, and review files remain immutable. `maxReviewRounds` bounds the loop.

## Configuration

The workspace root must contain `maintenance.json`:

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

All paths are relative to the workspace and must remain within it. The complete field constraints and defaults are listed in [Maintenance workspace configuration](configuration.md#maintenance-workspace-configuration).

## End-to-end procedure

### 1. Freeze the request

```sh
dsh-knowledge-maintenance create \
  --workspace ./knowledge-repository \
  --change kc-20260914-policy-refresh \
  --summary 'Refresh refund policy' \
  --intent 'Replace expired policy text with cited current policy' \
  --requested-by operator
```

`create` requires the configured corpus to be tracked by Git, clean, and byte-identical to `HEAD`. It records the repository revision, corpus SHA-256, and current-index fingerprint. The change identifier must match `kc-YYYYMMDD-<lowercase-id>`.

### 2. Record evidence

Evidence is appended to `evidence.jsonl`. Each item identifies its kind, locator, capture time, description, and exact SHA-256; repository evidence may also bind a revision and an optional excerpt. The CLI reads evidence as untrusted bytes and verifies the digest before accepting a claim reference.

Evidence locators do not grant network or filesystem authority. The orchestration layer must collect and store evidence under its own authorization policy.

### 3. Produce a proposal and validation cases

The Proposer writes one immutable `proposal.json` and `validation-cases.jsonl` in the next round directory. A proposal contains:

- material claims linked to evidence identifiers;
- atomic `add`, `replace`, or `remove` operations;
- operation-to-claim links;
- expected baseline document SHA-256 values for replace and remove;
- optional qualifications that preserve uncertainty.

The Proposer does not edit `corpus.jsonl`. Operations are applied to a materialized copy only.

### 4. Materialize and preflight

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

Materialization rechecks the baseline corpus digest and each expected document digest, applies operations deterministically, preserves one-object-per-line Generic JSONL output, and writes a candidate corpus plus a source diff under `cacheRoot`.

Preflight does not load a retrieval index or model. It checks evidence digests, claim coverage, operation references, document validity intervals, replacement relationships, unique identifiers, candidate digest stability, and required validation-case coverage. A failed preflight writes its immutable report and exits non-zero.

### 5. Independent review and final decision

The Reviewer reads the evidence, proposal, validation cases, materialized candidate, and source diff. It records findings and one legal decision:

- `approved`: candidate construction may proceed;
- `changes_requested`: a new immutable proposal round is required;
- `rejected`: the change ends without candidate construction.

The Reviewer should be a fresh agent or human review context and must not receive the Proposer's hidden reasoning. The review record references concrete evidence, claims, operations, and findings rather than approving free-form prose.

After the final review:

```sh
dsh-knowledge-maintenance record-decision \
  --workspace ./knowledge-repository \
  --change kc-20260914-policy-refresh \
  --round 1
```

The command binds the decision to the exact proposal, preflight, and review digests.

### 6. Build the candidate index

```sh
dsh-knowledge-maintenance build-candidate \
  --workspace ./knowledge-repository \
  --change kc-20260914-policy-refresh
```

Candidate construction copies the current index's tokenizer, chunking, analyzer, Dense identity, Exact/HNSW selection, and storage settings. It does not allow the proposal to change retrieval implementation choices.

The builder uses `derivedCacheDir` and `vectorCacheDir` when configured. If the current index retains Exact vectors, those vectors are verified and imported into the vector cache before encoding. Metadata-only updates can therefore encode zero vectors; text changes encode only missing Dense inputs. The candidate still receives a complete new SQLite database, Exact ordering, and any requested HNSW graph.

An incomplete candidate directory is removed after failure. A completed candidate and matching build report can be reused by a repeated command.

### 7. Compare Current and Candidate

```sh
dsh-knowledge-maintenance compare \
  --workspace ./knowledge-repository \
  --change kc-20260914-policy-refresh
```

The command loads independent providers for the current and candidate indexes and sends the same query, result limit, strategy, and resolved `asOf` value to both. It writes a detailed ignored comparison report and an immutable `candidate-validation.json` summary.

Validation cases have four categories:

| Category | Purpose | Default enforcement |
| --- | --- | --- |
| `target` | Required changed or newly added evidence must be retrieved | Required document must appear at or above `maxRequiredRank`, defaulting to `targetMaxRank` |
| `forbidden` | Removed, stale, or unsafe evidence must not appear | Every listed document is forbidden |
| `temporal` | Validity behavior must be correct at an explicit time | Required rank defaults to `targetMaxRank`; forbidden documents remain forbidden |
| `regression` | Existing query quality must remain stable | Contributes to aggregate metrics; individually critical only when it declares `maxRequiredRank` or forbidden documents |

Aggregate Current/Candidate metrics include Recall@10, MRR@10, nDCG@10, and Success@10. Candidate Recall@10 and nDCG@10 may fall by at most the configured regression thresholds. Any targeted, forbidden, temporal, or explicitly critical regression failure blocks application.

Reranker validation cases are rejected unless the workflow has separately frozen an identical reranker runtime configuration. `agent` cases belong to the orchestration scenario rather than the deterministic retrieval comparison.

### 8. Apply after human confirmation

```sh
dsh-knowledge-maintenance apply \
  --workspace ./knowledge-repository \
  --change kc-20260914-policy-refresh \
  --confirm kc-20260914-policy-refresh \
  --operator operator
```

`--confirm` must exactly equal `--change`. Immediately before replacement, the command rechecks:

- clean source corpus and unchanged baseline digest;
- unchanged current-index fingerprint;
- approved proposal, preflight, review, and decision digests;
- candidate corpus and index fingerprints;
- passing validation and comparison-report digest.

The command fsyncs the candidate corpus and atomically replaces only `corpus.jsonl`. It does not move the candidate index into production. The operator must inspect the resulting source and audit diff, then use the repository's existing commit and publication process.

## Interruption recovery

Application writes an ignored pending record before the atomic rename. If the process stops after replacement but before `application.json` is written, a repeated `apply` command validates the pending record and the resulting corpus digest and completes the durable audit record. An interruption before rename leaves the source unchanged.

Embedding batches are committed to the vector cache independently, so a failed candidate build can reuse completed batches. Materialized candidate corpora and complete candidate indexes are addressed by immutable input digests and may be reused only when every recorded link still matches.

## Operational checks

Before approving application, inspect:

1. evidence bytes and their recorded digests;
2. the proposal's claims, qualifications, and operation-to-evidence links;
3. the materialized source diff;
4. preflight and Reviewer findings;
5. candidate build statistics, especially document and vector reuse;
6. targeted, forbidden, temporal, critical, and aggregate regression results;
7. the final working-tree diff after application.

A passing comparison means the configured checks found no blocking retrieval regression. It is not proof that every changed claim is true, that the query set is complete, or that deployment is authorized.

## Limitations

- Only Generic JSONL and one Git-backed corpus are supported.
- The workflow assumes a single operator-controlled workspace and local command serialization, not distributed locking.
- Evidence storage and access control remain external responsibilities.
- Reviewer quality is one review signal, not a formal proof of factual correctness.
- HNSW reconstruction remains a full build even when every vector is reused.
- Large proposals can exceed agent context limits; evidence selection and change scope must remain bounded.
- Application modifies the source corpus only; Git publication and runtime index switching remain explicit separate operations.
