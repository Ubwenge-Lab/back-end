export const CONSENT_CODE_LENGTH = 6;
export const CONSENT_CODE_TTL_MS = 10 * 60 * 1000;
export const CONSENT_MAX_ATTEMPTS = 5;
export const CONSENT_RESEND_COOLDOWN_MS = 60 * 1000;
/** Sends (first + resends) for one challenge. */
export const CONSENT_MAX_SENDS = 3;
/** After the code is verified the hospital has this long to finish registering. */
export const CONSENT_GRANT_TTL_MS = 24 * 60 * 60 * 1000;
export const CONSENT_RATE_WINDOW_MS = 60 * 60 * 1000;
/** New challenges inside the window. */
export const CONSENT_MAX_PER_PATIENT = 5;
export const CONSENT_MAX_PER_PATIENT_HOSPITAL = 3;
export const CONSENT_MAX_PER_STAFF = 20;

/** The one generic message staff ever get about delivery. */
export const CONSENT_SENT_MESSAGE =
  'If the patient can be reached, a one-time code has been sent to them. Ask the patient to read it to you.';
