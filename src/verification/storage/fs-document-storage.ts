import { mkdir, readFile, rm, stat, writeFile } from 'fs/promises';
import { dirname, join, resolve } from 'path';
import { DocumentStorage } from './document-storage';

/**
 * LOCAL DIRECTORY storage for rehearsing the legacy-document migration against a scratch
 * database. Not for production: no signing, no access control beyond the file system. Keys are
 * confined to the base directory.
 */
export class FsDocumentStorage implements DocumentStorage {
  private readonly base: string;
  constructor(baseDir: string) {
    this.base = resolve(baseDir);
  }
  private path(key: string) {
    const p = resolve(join(this.base, key));
    if (!p.startsWith(this.base + '/')) throw new Error('key escapes the storage directory');
    return p;
  }
  isConfigured() {
    return true;
  }
  async put(key: string, body: Buffer, opts: { contentType: string }) {
    const p = this.path(key);
    await mkdir(dirname(p), { recursive: true });
    await writeFile(p, body);
    await writeFile(p + '.ct', opts.contentType);
  }
  async getSignedUrl(key: string, opts: { ttlSeconds: number }) {
    return { url: `file://${this.path(key)}`, expiresAt: new Date(Date.now() + opts.ttlSeconds * 1000) };
  }
  async get(key: string) {
    const p = this.path(key);
    return { body: await readFile(p), contentType: (await readFile(p + '.ct', 'utf8')).trim() };
  }
  async delete(key: string) {
    const p = this.path(key);
    await rm(p, { force: true });
    await rm(p + '.ct', { force: true });
  }
  async exists(key: string) {
    try {
      await stat(this.path(key));
      return true;
    } catch {
      return false;
    }
  }
}
