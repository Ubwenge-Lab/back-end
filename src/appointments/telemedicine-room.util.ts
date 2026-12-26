import { createHmac } from 'crypto';

/**
 * Secret for the Jitsi room-name HMAC. `ROOM_NAME_SECRET` when set; otherwise a key
 * derived from JWT_SECRET (so every deployment gets an unguessable name without new
 * config).
 */
function roomSecret(): string {
  const explicit = process.env.ROOM_NAME_SECRET;
  if (explicit && explicit.length >= 16) return explicit;
  const base = process.env.JWT_SECRET ?? '';
  return createHmac('sha256', base).update('evuze-room-name-v1').digest('hex');
}

/** Unguessable, stable Jitsi room name for an appointment (public meet.jit.si). */
export function telemedicineRoomName(appointmentId: string): string {
  const slug = createHmac('sha256', roomSecret())
    .update(appointmentId)
    .digest('hex')
    .slice(0, 32);
  return `EVUZE-${slug}`;
}
