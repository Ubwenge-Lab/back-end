import { generateKeyPairSync, randomBytes } from 'crypto';

/** A syntactically valid service account built at test time (never a real credential). */
export function fakeServiceAccountJson(): string {
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 1024,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  return JSON.stringify({
    project_id: `p-${randomBytes(3).toString('hex')}`,
    client_email: 'svc@p.example.test',
    private_key: privateKey,
  });
}
