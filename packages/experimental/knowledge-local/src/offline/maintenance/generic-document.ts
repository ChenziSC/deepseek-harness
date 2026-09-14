/** Canonical maintenance projection of a validated Generic JSONL document. */

import {
  corpusDocumentSourceMetadata,
  type CorpusDocument,
} from '../../corpus.ts'
import type { GenericKnowledgeDocument } from './records.ts'

/** Remove build-only timestamps while retaining every writable Generic field. */
export function genericKnowledgeDocument(document: CorpusDocument): GenericKnowledgeDocument {
  const metadata = corpusDocumentSourceMetadata(document)
  return {
    ...metadata,
    text: document.text,
    ...(document.supersedes === undefined ? {} : { supersedes: document.supersedes }),
  }
}
