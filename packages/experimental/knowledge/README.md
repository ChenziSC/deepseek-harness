---
description: "Experimental provider-neutral Service Definition for read-only knowledge retrieval."
kind: "package-reference"
---

# @deepseek-ai/dsh-knowledge

English | [中文](README.zh.md)

## Summary

Experimental Service Definition for read-only retrieval from an external knowledge corpus. It owns the provider-neutral `ctx.knowledge` API, branded document and chunk identifiers, ranked hits, and caller-visible error codes. It does not select a retrieval algorithm, read an index, or register a model tool.

## Table of Contents

- [API](#api)
- [Composition](#composition)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

<a id="api"></a>
## API

Providers extend the default `Knowledge` service and implement:

```ts
import type { KnowledgeSearchRequest, KnowledgeSearchResult } from '@deepseek-ai/dsh-knowledge'

interface Knowledge {
  search(request: KnowledgeSearchRequest, signal?: AbortSignal): Promise<KnowledgeSearchResult>
}
```

`request.query` must be non-empty and `request.maxResults` must be a positive integer. Optional `request.asOf` selects an explicit RFC 3339 instant for providers that support historical validity filtering. Retrieval algorithm selection, index layout, and reranking policy remain deployment-owned inside the provider. A hit carries its source document and chunk identifiers, optional title, Markdown section path, source label, source-owned version, inclusive start time, exclusive end time, directly superseded document, de-duplicated adjacent text, original chunk text, and a finite score comparable only within that response.

`KnowledgeError` exposes `KNOWLEDGE_INVALID_REQUEST`, `KNOWLEDGE_CANCELLED`, and `KNOWLEDGE_SEARCH_FAILED`. Provider-specific file, algorithm, and model details remain internal.

<a id="composition"></a>
## Composition

Do not mount this abstract package in `cordis.yml`. Mount one provider such as `@deepseek-ai/dsh-knowledge-local`; consumers depend only on `ctx.knowledge`.

<a id="model-experience"></a>
## Model Experience

Indirectly, through Consumers such as `dsh-tool-knowledge`, which decide whether search is exposed and how hits enter model context.

#### KV Cache effect

No direct invalidation; each Consumer owns any request-prefix changes.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- The first contract supports one read-only knowledge source per Cordis context.
- It has no write, collection-selection, provider-selection, or provider-specific tuning and diagnostic API.
- The API is experimental and carries no compatibility promise.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Maintainer details — click to expand</summary>

`tests/knowledge.spec.ts` verifies service registration on `ctx.knowledge` and stable `KnowledgeError` codes.

</details>
