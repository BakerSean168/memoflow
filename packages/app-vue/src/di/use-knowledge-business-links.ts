import { inject } from 'vue';
import type { KnowledgeDocumentRef } from '@memoflow/repository-contracts';
import type {
  KnowledgeBusinessLink,
  KnowledgeBusinessLinks,
  KnowledgeLinkFailure,
} from '@memoflow/repository-ui/host';
import { GOAL_KNOWLEDGE_SERVICE_KEY } from './keys';

/** Documents queried per pass; sequence and batching stay unchanged. */
const BATCH_SIZE = 8;

/**
 * Classify a thrown value without leaking its message.
 *
 * A `ResultErrorException` exposes its code; anything else is reduced to its
 * constructor name so callers still see the failure type they can act on.
 */
function failureCode(error: unknown): string {
  if (typeof error === 'object' && error !== null) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && code) return code;
    const name = (error as { name?: unknown }).name;
    if (typeof name === 'string' && name) return name;
  }
  return 'UNKNOWN';
}

/** Stable key for an external plugin object; the identity itself is the reference. */
function externalSubjectKey(subject: {
  pluginId: string;
  datasetId: string;
  objectType: string;
  objectId: string;
}): string {
  return `${subject.pluginId}/${subject.datasetId}/${subject.objectType}/${subject.objectId}`;
}

/** Resolve business labels through their owners; paths never become relation identities. */
export function useKnowledgeBusinessLinks() {
  const relations = inject(GOAL_KNOWLEDGE_SERVICE_KEY, null);
  return async (documents: KnowledgeDocumentRef[]): Promise<KnowledgeBusinessLinks> => {
    if (!relations) return { links: [], failures: [] };
    const result: KnowledgeBusinessLink[] = [];
    const failures: KnowledgeLinkFailure[] = [];
    const unique = [
      ...new Map(documents.map((document) => [document.documentId, document])).values(),
    ];
    for (let offset = 0; offset < unique.length; offset += BATCH_SIZE) {
      const batch = await Promise.all(
        unique.slice(offset, offset + BATCH_SIZE).map(async (document) => {
          const links: KnowledgeBusinessLink[] = [];
          try {
            const listed = await relations.listKnowledgeSubjectLinks({
              knowledgeDocument: document,
            });
            if (listed.ok) {
              for (const edge of listed.data) {
                const subjectId =
                  edge.subject.type === 'external'
                    ? externalSubjectKey(edge.subject)
                    : edge.subject.id;
                links.push({
                  documentId: document.documentId,
                  subjectType: edge.subject.type,
                  subjectId,
                  // Tombstones keep the original reference so the row still says
                  // what used to be linked instead of dropping the edge.
                  title: edge.title ?? subjectId,
                  state: edge.state,
                  reason: edge.reason,
                });
              }
            } else {
              // A rejected relation query down to this document only: its siblings
              // keep their links and the failure is recorded for diagnostics.
              failures.push({
                stage: 'relations',
                code: listed.error.code,
                documentId: document.documentId,
              });
            }
          } catch (error) {
            failures.push({
              stage: 'relations',
              code: failureCode(error),
              documentId: document.documentId,
            });
          }
          return links;
        }),
      );
      result.push(...batch.flat());
    }
    return { links: result, failures };
  };
}
