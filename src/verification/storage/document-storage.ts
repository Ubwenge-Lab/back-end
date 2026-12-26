import { randomBytes } from 'crypto';

/**
 * Provider-neutral private object storage for verification documents. Cloudflare R2 today,
 * an in-country server later: only the implementation behind this interface changes; object
 * keys stay the same, so migrating is "copy the objects, switch config".
 */
export interface DocumentStorage {
  /** False when the provider is not configured; callers answer 503 instead of failing later. */
  isConfigured(): boolean;
  put(key: string, body: Buffer, opts: { contentType: string }): Promise<void>;
  /** Short-lived read URL. Never log it. */
  getSignedUrl(key: string, opts: { ttlSeconds: number; contentType?: string }): Promise<{ url: string; expiresAt: Date }>;
  /** Server-side read (migration, legacy read fallback). Never log the body. */
  get(key: string): Promise<{ body: Buffer; contentType: string }>;
  delete(key: string): Promise<void>;
  exists(key: string): Promise<boolean>;
}

export const DOCUMENT_STORAGE = Symbol('DOCUMENT_STORAGE');

export class DocumentStorageNotConfiguredError extends Error {
  constructor() {
    super('document storage is not configured');
    this.name = 'DocumentStorageNotConfiguredError';
  }
}

export class DocumentStorageUnavailableError extends Error {
  constructor(cause?: string) {
    super(`document storage is unavailable${cause ? ` (${cause})` : ''}`);
    this.name = 'DocumentStorageUnavailableError';
  }
}

/**
 * `verification/<subjectType>/<subjectId>/<docId>-<random>`. The original filename is never
 * part of the key; the random suffix makes keys unguessable even if ids leak.
 */
export function buildDocumentKey(subjectType: string, subjectId: string, docId: string): string {
  const safe = (s: string) => s.replace(/[^A-Za-z0-9_-]/g, '');
  return `verification/${safe(subjectType).toLowerCase()}/${safe(subjectId)}/${safe(docId)}-${randomBytes(16).toString('hex')}`;
}
