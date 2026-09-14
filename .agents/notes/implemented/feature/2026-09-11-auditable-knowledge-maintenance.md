# Agent Note: Auditable knowledge maintenance

Status: implemented

English | [中文](2026-09-11-auditable-knowledge-maintenance.zh.md)

## Problem

The local knowledge capability can build and serve an immutable index, but it does not define how an agent may turn new evidence into a reviewed corpus change. Letting an agent edit the source corpus or a published index directly would lose the evidence-to-claim relationship, permit self-approval, mix content decisions with index mechanics, and make a failed or stale proposal difficult to detect. Rebuilding every benchmark or Dense vector for each content correction would add cost without validating the changed knowledge.

## Decision

Add an operator-initiated offline maintenance workflow for one Git-backed Generic JSONL corpus. A repository Skill orchestrates a Proposer Agent, deterministic checks, a fresh Reviewer Agent, candidate-index construction, Current/Candidate retrieval comparison, and an explicit human stop point. Deterministic maintenance commands own versioned records, baseline hashes, candidate materialization, review-round integrity, index comparison, and the preconditions for applying an approved proposal. The Skill never treats model prose as durable state or approval.

The workflow keeps raw evidence, reviewed corpus source, and retrieval indexes separate. Each material claim cites immutable evidence. Each proposal round is append-only and binds its operations to the exact baseline document digests. The Reviewer reads the raw evidence and source diff without receiving the Proposer's hidden reasoning, and records `approved`, `changes_requested`, or `rejected` in a machine-readable review. Approval permits candidate validation but does not permit application by itself.

Candidate validation builds a complete immutable index with the existing document and vector caches. Metadata-only updates encode no Dense vectors, and text changes encode only cache misses; SQLite, Exact ordering, and any HNSW graph may still be assembled completely. Ordinary knowledge changes run targeted, forbidden-document, temporal, and fixed regression cases against the current and candidate indexes instead of rebuilding the public benchmark corpora. A regression case contributes to aggregate Current/Candidate metrics by default; it becomes an individually enforced critical case only when it declares a maximum required rank or forbidden documents. Target and temporal cases always enforce their rank requirements. Retrieval-algorithm changes remain subject to the existing RAG evaluation requirements.

Applying a proposal requires a direct operator confirmation plus matching baseline corpus, current-index, proposal, review, candidate-corpus, and validation digests. Application modifies only the knowledge source working tree. The workflow does not commit, push, merge, create a pull request, switch a deployed index, or expose a runtime knowledge-write tool. The complete design lives in [`specs/rag/phase-seven/rag-plugin-phase-seven.md`](../../../../specs/rag/phase-seven/rag-plugin-phase-seven.md).

## Alternatives considered

**Let the model edit the corpus through a runtime tool.** Rejected because a retrieved document or ordinary user request could cause an unreviewed durable change, and the runtime would need authorization, concurrent-update, publication, and recovery semantics unrelated to read-only retrieval.

**Implement the workflow only as Skill instructions.** Rejected because prompt instructions cannot enforce baseline hashes, append-only review rounds, exact candidate materialization, or apply preconditions. The Skill owns orchestration while deterministic commands own persisted state and mutations.

**Require a complete public-dataset evaluation and full vector rebuild for every content update.** Rejected because those checks measure retrieval implementation changes rather than the correctness of one corpus edit. Targeted and fixed regression queries validate ordinary updates, while content-addressed caches reuse unchanged derivations and vectors.

**Automatically apply or commit every approved review.** Rejected because Reviewer approval is one input to a human-controlled source change, not deployment authorization. A stale baseline, failed candidate comparison, or operational concern must still stop application.

**Add a general knowledge-source registry and remote approval service first.** Rejected because the first workflow needs one local Git-backed corpus and explicit operator control. Multi-corpus routing, tenants, remote sources, and hosted approval remain separate problems.

## Verification

- The assembled BM25 workflow test records a request, evidence, proposal, preflight, independent review, final decision, candidate build, Current/Candidate validation, and application result.
- Add, replace, and remove operations fail on a mismatched corpus or document digest and materialize a deterministic candidate corpus without editing the baseline.
- Review records enforce evidence coverage, finding references, legal decisions, and immutable round transitions. The Skill requires a fresh Reviewer agent and never forwards hidden Proposer reasoning.
- Candidate construction reuses unchanged document derivations and Dense vectors, and ordinary content updates do not run full public benchmark matrices.
- Targeted, forbidden-document, temporal, and core regression cases compare the current and candidate indexes and prevent application on failure.
- A real regression run used 40 queries each from SciFact, MLDR English, MLDR Chinese, T2Ranking, and MLQA English-Chinese across BM25, Dense Exact, and Hybrid retrieval. All 15 metadata-only Current/Candidate comparisons passed with identical ranked document lists, zero Recall@10, MRR@10, nDCG@10, and Success@10 deltas, and no targeted, forbidden-document, temporal, or critical-regression failures.
- Application requires direct operator confirmation and matching recorded digests, modifies only the corpus working tree, and performs no Git or deployment operation.

## Consequences

The CLI adds append-only audit files and ignored candidate artifacts to each maintained workspace. It rebuilds complete target indexes while reusing document derivations and Dense vectors; HNSW construction remains a full rebuild. Explicit reranker cases require a separately frozen runtime configuration, and Agent behavior cases remain the Skill scenario runner's responsibility.

The workflow can create a false sense of correctness if Reviewer quality is treated as proof rather than one review signal. Evidence access may expose sensitive material unless the source repository and evidence store enforce their own authorization. Generic JSONL produces coarse line diffs for long documents. HNSW reconstruction can remain expensive even when Dense vectors are reused. A large or weakly scoped update can exceed Agent context limits; the first workflow therefore requires bounded evidence selection and escalates unresolved changes instead of scanning the complete corpus with a generation model.
