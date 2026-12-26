import { DocumentStorage } from './document-storage';

/** Test fake (also usable for local development). Holds objects in process memory only. */
export class InMemoryDocumentStorage implements DocumentStorage {
  readonly objects = new Map<string, { body: Buffer; contentType: string }>();
  readonly signed: Array<{ key: string; ttlSeconds: number }> = [];
  constructor(private configured = true, private readonly now: () => Date = () => new Date()) {}

  isConfigured() {
    return this.configured;
  }
  async put(key: string, body: Buffer, opts: { contentType: string }) {
    this.objects.set(key, { body: Buffer.from(body), contentType: opts.contentType });
  }
  async getSignedUrl(key: string, opts: { ttlSeconds: number }) {
    if (!this.objects.has(key)) throw new Error('not found');
    this.signed.push({ key, ttlSeconds: opts.ttlSeconds });
    const expiresAt = new Date(this.now().getTime() + opts.ttlSeconds * 1000);
    return { url: `memory://signed/${encodeURIComponent(key)}?exp=${expiresAt.getTime()}`, expiresAt };
  }
  async get(key: string) {
    const o = this.objects.get(key);
    if (!o) throw new Error('not found');
    return { body: Buffer.from(o.body), contentType: o.contentType };
  }
  async delete(key: string) {
    this.objects.delete(key);
  }
  async exists(key: string) {
    return this.objects.has(key);
  }
}
