/**
 * Push diagnostics (SYSTEM_ADMIN). Pure helpers: error-code sanitising, plain-English hints and the
 * process-wide Firebase init state that the setup check reads without initialising anything.
 * Nothing here ever sees or returns a device token or a credential.
 */

/** Firebase Admin error codes look like `messaging/xyz` or `app/xyz`. Anything else is not echoed. */
const CODE_PATTERN = /^(messaging|app|auth)\/[a-z0-9-]{1,60}$/;

export function sanitizeFcmCode(code: unknown): string {
  return typeof code === 'string' && CODE_PATTERN.test(code)
    ? code
    : 'unknown-error';
}

export type FirebaseInitState = 'ok' | 'failed' | 'skipped';

/** Updated by PushService when it (lazily) initialises Firebase. */
export const pushRuntimeState: {
  firebaseInit: FirebaseInitState | 'not-initialised-yet';
  initErrorCode?: string;
} = { firebaseInit: 'not-initialised-yet' };

export function setFirebaseInitState(
  s: FirebaseInitState,
  errorCode?: string,
): void {
  pushRuntimeState.firebaseInit = s;
  pushRuntimeState.initErrorCode = errorCode;
}

/** Project the app's google-services.json should match on staging (hint text only). */
export const STAGING_FIREBASE_PROJECT = 'e-vuze-5521a';

const HINTS: Record<string, string> = {
  'messaging/registration-token-not-registered':
    'FCM says this device token is no longer valid (app reinstalled, data cleared or token rotated). Open the app on the phone while signed in so it registers a fresh token, then run the test again.',
  'messaging/invalid-registration-token':
    'FCM says the stored device token is malformed. Open the app on the phone while signed in to register a fresh one, then run the test again.',
  'messaging/invalid-argument':
    'FCM rejected the message or the stored token as invalid. The token was probably registered by a build of the app that belongs to another Firebase project, or is corrupt. Re-open the app while signed in and retest.',
  'messaging/mismatched-credential': `The service account on the server belongs to a different Firebase project than the app's google-services.json. Expected project ${STAGING_FIREBASE_PROJECT} (staging): create the service-account key in that project, or build the app with that project's google-services.json.`,
  'messaging/third-party-auth-error': `FCM could not authenticate the push with the platform (for iOS this is usually a missing or wrong APNs key in Firebase; on Android, check that Firebase Cloud Messaging API is enabled in project ${STAGING_FIREBASE_PROJECT}).`,
  'messaging/internal-error':
    'FCM had a temporary internal error. Wait a minute and run the test again; if it repeats, check the Firebase status page.',
  'messaging/server-unavailable':
    'FCM was temporarily unavailable. Wait a minute and run the test again.',
  'messaging/unavailable':
    'FCM was temporarily unavailable. Wait a minute and run the test again.',
  'messaging/quota-exceeded':
    'FCM rate or quota limit reached. Wait a few minutes and run the test again.',
  'messaging/sender-id-mismatch': `The device token was issued for another Firebase sender than the server's project. Build the app with the google-services.json of project ${STAGING_FIREBASE_PROJECT} and sign in again.`,
  'app/invalid-credential': `The server could not authenticate with Google using the service account (key revoked, deleted, wrong, or the server clock is far off). Create a new key for project ${STAGING_FIREBASE_PROJECT} and update FIREBASE_SERVICE_ACCOUNT_JSON / _B64.`,
  'app/invalid-app-options':
    'Firebase rejected the service account settings. Re-paste the whole service-account JSON.',
  'messaging/invalid-credential':
    'Firebase rejected the service account credential. Create a new key and update FIREBASE_SERVICE_ACCOUNT_JSON / _B64.',
};

export function hintForCode(code: string): string {
  return (
    HINTS[code] ??
    `FCM returned an unexpected error (${code}). Check the server logs ("Push send error") and the Firebase console for project ${STAGING_FIREBASE_PROJECT}.`
  );
}

export interface DiagnosisFacts {
  configured: boolean;
  misconfigured: boolean;
  firebaseInit: FirebaseInitState;
  initErrorCode?: string;
  activeDevices: number;
  revokedDevices: number;
  skippedBecause?:
    | 'unconfigured'
    | 'no-devices'
    | 'prefs'
    | 'quiet-hours'
    | 'init-failed';
  attempted: boolean;
  sent: number;
  failed: number;
  errorCodes: string[];
  sendRequested: boolean;
}

/** One plain-English next step. Most blocking problem first. */
export function buildHint(f: DiagnosisFacts): string {
  if (f.misconfigured) {
    return 'FIREBASE_SERVICE_ACCOUNT_JSON / _B64 is set but is not a valid service-account key (it must contain project_id, client_email and private_key). Re-paste the whole JSON file from Firebase console > Project settings > Service accounts and redeploy.';
  }
  if (!f.configured) {
    return `Push is not configured on the server. Set FIREBASE_SERVICE_ACCOUNT_JSON (or _B64) from project ${STAGING_FIREBASE_PROJECT} and redeploy.`;
  }
  if (f.firebaseInit === 'failed') {
    return `Firebase failed to initialise with the configured service account${f.initErrorCode ? ` (${f.initErrorCode})` : ''}. ${hintForCode(f.initErrorCode ?? 'app/invalid-credential')}`;
  }
  if (f.activeDevices === 0) {
    return f.revokedDevices > 0
      ? 'This account only has revoked device tokens (FCM reported them dead). Open the app on the phone while signed in so it registers a new token.'
      : 'No device is registered for this account. On the phone: sign in, allow notifications, and make sure the app can reach Firebase (the app registers its token after login). If the app says it registered, check its push-setup status in Profile.';
  }
  if (f.skippedBecause === 'prefs') {
    return 'This account has push switched off (Profile > Notifications). Turn push notifications on for it and retest.';
  }
  if (f.skippedBecause === 'quiet-hours') {
    return 'Quiet hours (Kigali time) are active for this account, so push is suppressed right now. Retest outside the window or switch quiet hours off.';
  }
  if (f.errorCodes.length > 0) {
    return hintForCode(f.errorCodes[0]);
  }
  if (f.attempted && f.sent > 0) {
    return 'FCM accepted the test push. If nothing shows on the phone: check Android notification settings for E-Vuze (channel enabled, battery optimisation off, not in Do Not Disturb) and that the app version matches the Firebase project.';
  }
  if (!f.sendRequested) {
    return 'Setup looks fine on the server side. Repeat with { "send": true } to send one test push to the account.';
  }
  return 'No push was sent. See skippedBecause.';
}
