import { Injectable, Logger } from '@nestjs/common';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import {
  DocumentStorage,
  DocumentStorageNotConfiguredError,
  DocumentStorageUnavailableError,
} from './document-storage';

/**
 * S3-compatible implementation (Cloudflare R2 today). Env:
 *   R2_ACCOUNT_ID (or R2_ENDPOINT), R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY,
 *   DOCUMENT_R2_BUCKET (falls back to R2_BUCKET).
 *   Optional own credentials for documents (each falls back to the R2_* value):
 *   DOCUMENT_R2_ACCOUNT_ID, DOCUMENT_R2_ENDPOINT, DOCUMENT_R2_ACCESS_KEY_ID,
 *   DOCUMENT_R2_SECRET_ACCESS_KEY. An endpoint pasted with a trailing bucket path is reduced to its origin.
 * Fails closed: with any of these missing, isConfigured() is false and every call throws
 * DocumentStorageNotConfiguredError. Credentials, file contents and signed URLs are never logged.
 */
/** The S3 endpoint is the account origin; a pasted "https://host/bucket" would double the bucket in path-style requests. */
export function normaliseEndpoint(raw: string): string {
  if (!raw) return '';
  try {
    return new URL(raw).origin;
  } catch {
    return raw;
  }
}

@Injectable()
export class R2DocumentStorage implements DocumentStorage {
  private readonly logger = new Logger(R2DocumentStorage.name);
  private client: S3Client | null = null;

  constructor(private readonly env: NodeJS.ProcessEnv = process.env) {}

  private config() {
    const e = this.env;
    // Documents may use their own token and endpoint (DOCUMENT_R2_*); each value falls back to the
    // shared R2_* one, so a single shared token keeps working.
    const pick = (own: string, shared: string) => e[own]?.trim() || e[shared]?.trim() || '';
    const accountId = pick('DOCUMENT_R2_ACCOUNT_ID', 'R2_ACCOUNT_ID');
    const rawEndpoint =
      pick('DOCUMENT_R2_ENDPOINT', 'R2_ENDPOINT') ||
      (accountId ? `https://${accountId}.r2.cloudflarestorage.com` : '');
    const endpoint = normaliseEndpoint(rawEndpoint);
    const accessKeyId = pick('DOCUMENT_R2_ACCESS_KEY_ID', 'R2_ACCESS_KEY_ID');
    const secretAccessKey = pick('DOCUMENT_R2_SECRET_ACCESS_KEY', 'R2_SECRET_ACCESS_KEY');
    const bucket = e.DOCUMENT_R2_BUCKET?.trim() || e.R2_BUCKET?.trim();
    if (!endpoint || !accessKeyId || !secretAccessKey || !bucket) return null;
    return { endpoint, accessKeyId, secretAccessKey, bucket };
  }

  isConfigured(): boolean {
    return this.config() !== null;
  }

  private conn(): { s3: S3Client; bucket: string } {
    const cfg = this.config();
    if (!cfg) throw new DocumentStorageNotConfiguredError();
    if (!this.client) {
      this.client = new S3Client({
        region: 'auto',
        endpoint: cfg.endpoint,
        forcePathStyle: true,
        credentials: { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey },
      });
    }
    return { s3: this.client, bucket: cfg.bucket };
  }

  async put(key: string, body: Buffer, opts: { contentType: string }): Promise<void> {
    const { s3, bucket } = this.conn();
    try {
      await s3.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: body,
          ContentType: opts.contentType,
          ContentLength: body.length,
          CacheControl: 'private, no-store',
        }),
      );
    } catch (err) {
      this.logger.error(`Document upload to storage failed: ${(err as Error).name}`);
      throw new DocumentStorageUnavailableError();
    }
  }

  async getSignedUrl(key: string, opts: { ttlSeconds: number; contentType?: string }) {
    const { s3, bucket } = this.conn();
    try {
      const url = await getSignedUrl(
        s3,
        new GetObjectCommand({
          Bucket: bucket,
          Key: key,
          ResponseContentType: opts.contentType,
          ResponseContentDisposition: 'inline',
          ResponseCacheControl: 'private, no-store',
        }),
        { expiresIn: opts.ttlSeconds },
      );
      return { url, expiresAt: new Date(Date.now() + opts.ttlSeconds * 1000) };
    } catch (err) {
      this.logger.error(`Document signing failed: ${(err as Error).name}`);
      throw new DocumentStorageUnavailableError();
    }
  }

  async get(key: string): Promise<{ body: Buffer; contentType: string }> {
    const { s3, bucket } = this.conn();
    try {
      const out = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      const bytes = out.Body ? await out.Body.transformToByteArray() : new Uint8Array();
      return { body: Buffer.from(bytes), contentType: out.ContentType || 'application/octet-stream' };
    } catch (err) {
      this.logger.error(`Document read failed: ${(err as Error).name}`);
      throw new DocumentStorageUnavailableError();
    }
  }

  async delete(key: string): Promise<void> {
    const { s3, bucket } = this.conn();
    try {
      await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
    } catch (err) {
      this.logger.error(`Document delete failed: ${(err as Error).name}`);
      throw new DocumentStorageUnavailableError();
    }
  }

  async exists(key: string): Promise<boolean> {
    const { s3, bucket } = this.conn();
    try {
      await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
      return true;
    } catch (err) {
      const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
      if (e.name === 'NotFound' || e.name === 'NoSuchKey' || e.$metadata?.httpStatusCode === 404) return false;
      this.logger.error(`Document exists check failed: ${e.name}`);
      throw new DocumentStorageUnavailableError();
    }
  }
}
