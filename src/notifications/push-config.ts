/**
 * Firebase service-account loading for push. Pure and synchronous: it never imports
 * firebase-admin and never logs or returns anything except the parsed credential to the one
 * caller that hands it to the SDK. `isPushConfigured` is what the setup check reports.
 */
export interface FirebaseServiceAccount {
  project_id: string;
  client_email: string;
  private_key: string;
  [k: string]: unknown;
}

type Env = Record<string, string | undefined>;

export function loadServiceAccount(
  env: Env = process.env,
): FirebaseServiceAccount | null {
  const json = env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim();
  const b64 = env.FIREBASE_SERVICE_ACCOUNT_B64?.trim();
  let raw: string | undefined = json || undefined;
  if (!raw && b64) {
    try {
      raw = Buffer.from(b64, 'base64').toString('utf8');
    } catch {
      return null;
    }
  }
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      parsed &&
      typeof parsed === 'object' &&
      typeof parsed.project_id === 'string' &&
      parsed.project_id &&
      typeof parsed.client_email === 'string' &&
      parsed.client_email &&
      typeof parsed.private_key === 'string' &&
      parsed.private_key.includes('PRIVATE KEY')
    ) {
      return parsed as FirebaseServiceAccount;
    }
  } catch {
    /* invalid JSON: treated as not configured */
  }
  return null;
}

/** True when a usable service account is present in the environment (value never exposed). */
export function isPushConfigured(env: Env = process.env): boolean {
  return loadServiceAccount(env) !== null;
}

/** True when a variable is set but unusable (helps the owner notice a bad paste). */
export function isPushMisconfigured(env: Env = process.env): boolean {
  const set = !!(
    env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim() ||
    env.FIREBASE_SERVICE_ACCOUNT_B64?.trim()
  );
  return set && !isPushConfigured(env);
}
