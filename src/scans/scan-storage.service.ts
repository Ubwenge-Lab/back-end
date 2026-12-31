import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { SCAN_URL_TTL_SECONDS } from './scan.util';

/**
 * Thin wrapper over the S3 API (Cloudflare R2 in staging/production, MinIO in tests).
 * Credentials come from env and are never logged. When storage is not configured every
 * call fails with 503; there is deliberately no database fallback.
 */
@Injectable()
export class ScanStorageService {
  private readonly logger = new Logger(ScanStorageService.name);
  private client: S3Client | null = null;

  private config() {
    const accountId = process.env.R2_ACCOUNT_ID?.trim();
    const endpoint =
      process.env.R2_ENDPOINT?.trim() ||
      (accountId ? `https://${accountId}.r2.cloudflarestorage.com` : '');
    const accessKeyId = process.env.R2_ACCESS_KEY_ID?.trim();
    const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY?.trim();
    const bucket = process.env.R2_BUCKET?.trim();
    if (!endpoint || !accessKeyId || !secretAccessKey || !bucket) return null;
    return { endpoint, accessKeyId, secretAccessKey, bucket };
  }

  isConfigured(): boolean {
    return this.config() !== null;
  }

  private get(): { s3: S3Client; bucket: string } {
    const cfg = this.config();
    if (!cfg) {
      throw new ServiceUnavailableException(
        'Scan storage is not configured on this server',
      );
    }
    if (!this.client) {
      this.client = new S3Client({
        region: 'auto',
        endpoint: cfg.endpoint,
        forcePathStyle: true,
        credentials: {
          accessKeyId: cfg.accessKeyId,
          secretAccessKey: cfg.secretAccessKey,
        },
      });
    }
    return { s3: this.client, bucket: cfg.bucket };
  }

  async put(key: string, body: Buffer, contentType: string): Promise<void> {
    const { s3, bucket } = this.get();
    try {
      await s3.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: body,
          ContentType: contentType,
          ContentLength: body.length,
        }),
      );
    } catch (err) {
      this.logger.error(`Scan upload to storage failed: ${(err as Error).name}`);
      throw new ServiceUnavailableException('Scan storage is unavailable');
    }
  }

  async remove(key: string): Promise<void> {
    const { s3, bucket } = this.get();
    await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
  }

  async signedGetUrl(key: string, mimeType: string): Promise<string> {
    const { s3, bucket } = this.get();
    return getSignedUrl(
      s3,
      new GetObjectCommand({
        Bucket: bucket,
        Key: key,
        ResponseContentType: mimeType,
        ResponseContentDisposition: 'inline',
      }),
      { expiresIn: SCAN_URL_TTL_SECONDS },
    );
  }
}
