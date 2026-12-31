/**
 * Short, neutral push copy (en/fr/rw). No medical detail, no names, no codes: a lock screen is
 * public. Only types in PUSH_TYPES are ever pushed; everything else stays in-app only.
 */
export type PushLocale = 'en' | 'fr' | 'rw';

export interface PushCopyParams {
  /** APPOINTMENT_REMINDER: which reminder. */
  variant?: 'h24' | 'h1' | 'h1_online' | 'min' | 'min_online';
  /** APPOINTMENT_REMINDER min / min_online: minutes before the start (e.g. 10). */
  minutes?: number;
  /** APPOINTMENT_REMINDER: already formatted, e.g. "09:00 (Kigali time)". */
  time?: string;
  /** APPOINTMENT_REMINDER h24: where the appointment day falls relative to now (Kigali dates). */
  day?: 'today' | 'tomorrow';
}

type Copy = { title: string; body: (p: PushCopyParams) => string };

const T = (
  title: string,
  body: string | ((p: PushCopyParams) => string),
): Copy => ({
  title,
  body: typeof body === 'function' ? body : () => body,
});

const COPY: Record<string, Record<PushLocale, Copy>> = {
  PRESCRIPTION_READY: {
    en: T('Prescription', 'Your prescription is ready.'),
    fr: T('Ordonnance', 'Votre ordonnance est prête.'),
    rw: T('Ordonansi', 'Ordonansi yawe irateguye.'),
  },
  ORDER_PLACED: {
    en: T('Order', 'A new order was placed. Open the app.'),
    fr: T('Commande', 'Une nouvelle commande a été passée. Ouvrez l’app.'),
    rw: T('Komande', 'Komande nshya yashyizweho. Fungura porogaramu.'),
  },
  ORDER_ACCEPTED: {
    en: T('Order update', 'Your order was accepted.'),
    fr: T('Commande', 'Votre commande a été acceptée.'),
    rw: T('Komande', 'Komande yawe yemewe.'),
  },
  ORDER_PREPARING: {
    en: T('Order update', 'Your order is being prepared.'),
    fr: T('Commande', 'Votre commande est en préparation.'),
    rw: T('Komande', 'Komande yawe iritegurwa.'),
  },
  ORDER_OUT_FOR_DELIVERY: {
    en: T('Order update', 'Your order is on its way.'),
    fr: T('Commande', 'Votre commande est en route.'),
    rw: T('Komande', 'Komande yawe iri mu nzira.'),
  },
  ORDER_READY_FOR_PICKUP: {
    en: T('Order update', 'Your order is ready for pickup.'),
    fr: T('Commande', 'Votre commande est prête à être retirée.'),
    rw: T('Komande', 'Komande yawe irateguye gufatwa.'),
  },
  ORDER_DELIVERED: {
    en: T('Order update', 'Your order was delivered.'),
    fr: T('Commande', 'Votre commande a été livrée.'),
    rw: T('Komande', 'Komande yawe yagejejwe.'),
  },
  ORDER_CANCELLED: {
    en: T('Order update', 'Your order was cancelled.'),
    fr: T('Commande', 'Votre commande a été annulée.'),
    rw: T('Komande', 'Komande yawe yahagaritswe.'),
  },
  APPOINTMENT_BOOKED: {
    en: T(
      'Appointment',
      'An appointment was booked. Open the app for details.',
    ),
    fr: T('Rendez-vous', 'Un rendez-vous a été réservé. Ouvrez l’app.'),
    rw: T('Gahunda', 'Gahunda yashyizweho. Fungura porogaramu.'),
  },
  APPOINTMENT_REMINDER: {
    en: T('Appointment reminder', (p) =>
      p.variant === 'min_online'
        ? 'Your video room is open, join now.'
        : p.variant === 'min'
          ? `Your appointment starts in ${p.minutes ?? 10} minutes, at ${p.time ?? ''}`
          : p.variant === 'h1_online'
            ? 'Your video visit starts in about 1 hour. The room opens soon.'
            : p.variant === 'h1'
              ? `Appointment in about 1 hour, at ${p.time ?? ''}`
              : `Appointment ${p.day === 'tomorrow' ? 'tomorrow ' : p.day === 'today' ? 'today ' : ''}at ${p.time ?? ''}`,
    ),
    fr: T('Rappel de rendez-vous', (p) =>
      p.variant === 'min_online'
        ? 'Votre salle vidéo est ouverte, rejoignez maintenant.'
        : p.variant === 'min'
          ? `Votre rendez-vous commence dans ${p.minutes ?? 10} minutes, à ${p.time ?? ''}`
          : p.variant === 'h1_online'
            ? 'Votre consultation vidéo commence dans environ 1 heure. La salle ouvre bientôt.'
            : p.variant === 'h1'
              ? `Rendez-vous dans environ 1 heure, à ${p.time ?? ''}`
              : `Rendez-vous ${p.day === 'tomorrow' ? 'demain ' : p.day === 'today' ? 'aujourd’hui ' : ''}à ${p.time ?? ''}`,
    ),
    rw: T('Kwibutsa gahunda', (p) =>
      p.variant === 'min_online'
        ? 'Icyumba cya videwo cyarafunguwe, injira nonaha.' // rw: best effort, needs native review
        : p.variant === 'min'
          ? `Gahunda yawe itangira nyuma y’iminota ${p.minutes ?? 10}, saa ${p.time ?? ''}` // rw: best effort
          : p.variant === 'h1_online'
            ? 'Isura ya videwo itangira nyuma y’isaha imwe. Icyumba kigiye gufungurwa.'
            : p.variant === 'h1'
              ? `Gahunda nyuma y’isaha imwe, saa ${p.time ?? ''}`
              : `Gahunda ${p.day === 'tomorrow' ? 'ejo ' : p.day === 'today' ? 'uyu munsi ' : ''}saa ${p.time ?? ''}`,
    ),
  },
  PATIENT_CONSENT_REQUEST: {
    en: T(
      'Consent request',
      'A hospital asked to add you as a patient. Open the app.',
    ),
    fr: T(
      'Demande de consentement',
      'Un hôpital demande à vous ajouter comme patient. Ouvrez l’app.',
    ),
    rw: T(
      'Gusaba uburenganzira',
      'Ibitaro byasabye kukwandika nk’umurwayi. Fungura porogaramu.',
    ),
  },
};

/** Types that may be pushed. Anything else (chat text, stock, admin alerts) never leaves the app. */
export const PUSH_TYPES: ReadonlySet<string> = new Set(Object.keys(COPY));

export function normalizeLocale(raw?: string | null): PushLocale {
  const l = (raw ?? '').toLowerCase().slice(0, 2);
  return l === 'fr' || l === 'rw' ? l : 'en';
}

export function buildPushMessage(
  type: string,
  locale?: string | null,
  params: PushCopyParams = {},
): { title: string; body: string } | null {
  const entry = COPY[type];
  if (!entry) return null;
  const c = entry[normalizeLocale(locale)];
  return { title: c.title, body: c.body(params) };
}

/** Generic copy for the SYSTEM_ADMIN push test. Not in PUSH_TYPES: never sent by a domain event. */
const TEST_COPY: Record<PushLocale, { title: string; body: string }> = {
  en: {
    title: 'E-Vuze test notification',
    body: 'If you can read this, push notifications work on this phone.',
  },
  fr: {
    title: 'Notification de test E-Vuze',
    body: 'Si vous lisez ceci, les notifications push fonctionnent sur ce téléphone.',
  },
  // rw: best effort, needs native review
  rw: {
    title: 'Ubutumwa bw’igerageza bwa E-Vuze',
    body: 'Niba usoma ibi, ubutumwa bugera kuri iyi telefoni.',
  },
};

export function buildTestPushMessage(locale?: string | null): {
  title: string;
  body: string;
} {
  return TEST_COPY[normalizeLocale(locale)];
}
