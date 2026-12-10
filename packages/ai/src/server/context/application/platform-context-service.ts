/** Markdown is authoritative; revisions are content hashes, indexes are disposable. */
export type ContextLayer = 'daily' | 'digest';
export interface ContextDocument {
  datasetId: string;
  objectType: string;
  objectId: string;
  layer: ContextLayer;
  status: string;
  sourceRef: string;
  observedAt: string;
  revision: string;
  content: string;
}
export interface ContextChunk {
  path: string;
  headingPath: string[];
  lineStart: number;
  lineEnd: number;
  content: string;
  revision: string;
}
/**
 * A search hit carries the owning document's provenance alongside the chunk so
 * an agent can cite source, status and revision without a second lookup. Only
 * `search` returns this shape; `edit` still accepts a plain `ContextChunk`.
 */
export interface ContextSearchHit extends ContextChunk {
  datasetId: string;
  objectType: string;
  objectId: string;
  layer: ContextLayer;
  status: string;
  sourceRef: string;
  observedAt: string;
}
export interface ContextFilter {
  datasetId: string;
  objectType?: string;
  layer?: ContextLayer;
}
export interface ContextWrite {
  document: Omit<ContextDocument, 'revision'>;
  expectedRevision: string | null;
  expectedMtime?: number;
}
export interface PlatformContextService {
  get(path: string): Promise<ContextDocument | null>;
  write(input: ContextWrite): Promise<ContextDocument>;
  edit(path: string, chunk: ContextChunk, content: string): Promise<ContextDocument>;
  delete(path: string, expectedRevision: string): Promise<void>;
  list(filter: ContextFilter): Promise<ContextDocument[]>;
  search(query: string, filter: ContextFilter, limit?: number): Promise<ContextSearchHit[]>;
  stat(filter: ContextFilter): Promise<{ documents: number; chunks: number }>;
  rebuildIndex(): Promise<void>;
}

export type ContextServiceErrorCode = 'CONFLICT' | 'INVALID_PATH';

/** Typed boundary failure so callers branch on `code`, never on message text. */
export class ContextServiceError extends Error {
  constructor(readonly code: ContextServiceErrorCode) {
    super(code);
    this.name = 'ContextServiceError';
  }
}
