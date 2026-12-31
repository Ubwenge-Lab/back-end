import { R2DocumentStorage, normaliseEndpoint } from './r2-document-storage';

const v = (n: string) => `${n}-${Math.random().toString(36).slice(2)}`;

describe('R2DocumentStorage configuration', () => {
  it('is not configured without anything set', () => {
    expect(new R2DocumentStorage({} as NodeJS.ProcessEnv).isConfigured()).toBe(false);
  });

  it('works with the shared R2_* values and a documents bucket', () => {
    const env = {
      R2_ACCOUNT_ID: v('acct'),
      R2_ACCESS_KEY_ID: v('id'),
      R2_SECRET_ACCESS_KEY: v('sec'),
      DOCUMENT_R2_BUCKET: v('bucket'),
    } as unknown as NodeJS.ProcessEnv;
    expect(new R2DocumentStorage(env).isConfigured()).toBe(true);
  });

  it('works with documents-only credentials and no shared R2_* values', () => {
    const env = {
      DOCUMENT_R2_ENDPOINT: 'https://acct.r2.cloudflarestorage.com/some-bucket',
      DOCUMENT_R2_ACCESS_KEY_ID: v('id'),
      DOCUMENT_R2_SECRET_ACCESS_KEY: v('sec'),
      DOCUMENT_R2_BUCKET: v('bucket'),
    } as unknown as NodeJS.ProcessEnv;
    expect(new R2DocumentStorage(env).isConfigured()).toBe(true);
  });

  it('stays closed when the secret is missing', () => {
    const env = {
      DOCUMENT_R2_ENDPOINT: 'https://acct.r2.cloudflarestorage.com',
      DOCUMENT_R2_ACCESS_KEY_ID: v('id'),
      DOCUMENT_R2_BUCKET: v('bucket'),
    } as unknown as NodeJS.ProcessEnv;
    expect(new R2DocumentStorage(env).isConfigured()).toBe(false);
  });

  it('reduces an endpoint with a bucket path to its origin', () => {
    expect(normaliseEndpoint('https://acct.r2.cloudflarestorage.com/evuze-staging-documents')).toBe(
      'https://acct.r2.cloudflarestorage.com',
    );
    expect(normaliseEndpoint('https://acct.r2.cloudflarestorage.com')).toBe('https://acct.r2.cloudflarestorage.com');
    expect(normaliseEndpoint('')).toBe('');
  });
});
