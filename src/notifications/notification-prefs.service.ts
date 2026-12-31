import { toKigaliParts } from '../common/time/kigali';
import { BadRequestException, Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { UpdateNotificationPrefsDto } from './dto/notification-prefs.dto';

export interface PrefsView {
  pushEnabled: boolean;
  appointmentReminders: boolean;
  medicationReminders: boolean;
  /** Kigali-time "HH:MM" window during which push is silent; null = off. */
  quietHours: { start: string; end: string } | null;
}

export interface PrefsRow {
  pushEnabled: boolean;
  appointmentReminders: boolean;
  medicationReminders: boolean;
  quietStartMin: number | null;
  quietEndMin: number | null;
}

export const DEFAULT_PREFS: PrefsRow = {
  pushEnabled: true,
  appointmentReminders: true,
  medicationReminders: true,
  quietStartMin: null,
  quietEndMin: null,
};

export function parseHm(v: string): number {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(v);
  if (!m)
    throw new BadRequestException('quiet hours must be HH:MM (00:00-23:59)');
  return Number(m[1]) * 60 + Number(m[2]);
}

export function fmtHm(min: number): string {
  const h = Math.floor(min / 60);
  return `${String(h).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
}

/** True when `now`, read as Kigali time (Africa/Kigali), falls in [start, end); the window may wrap midnight. */
export function inQuietHours(p: PrefsRow, now: Date): boolean {
  if (p.quietStartMin == null || p.quietEndMin == null) return false;
  const k = toKigaliParts(now);
  const m = k.hour * 60 + k.minute;
  const { quietStartMin: s, quietEndMin: e } = p;
  return s < e ? m >= s && m < e : m >= s || m < e;
}

export function toView(p: PrefsRow): PrefsView {
  return {
    pushEnabled: p.pushEnabled,
    appointmentReminders: p.appointmentReminders,
    medicationReminders: p.medicationReminders,
    quietHours:
      p.quietStartMin != null && p.quietEndMin != null
        ? { start: fmtHm(p.quietStartMin), end: fmtHm(p.quietEndMin) }
        : null,
  };
}

@Injectable()
export class NotificationPrefsService {
  constructor(private readonly prisma: PrismaService) {}

  async get(userId: string): Promise<PrefsView> {
    const row = await this.prisma.notificationPref.findUnique({
      where: { userId },
    });
    return toView(row ?? DEFAULT_PREFS);
  }

  /** Partial update: only the fields sent change. `quietHours: null` switches quiet hours off. */
  async update(
    userId: string,
    dto: UpdateNotificationPrefsDto,
  ): Promise<PrefsView> {
    const data: Partial<PrefsRow> = {};
    if (dto.pushEnabled !== undefined) data.pushEnabled = dto.pushEnabled;
    if (dto.appointmentReminders !== undefined)
      data.appointmentReminders = dto.appointmentReminders;
    if (dto.medicationReminders !== undefined)
      data.medicationReminders = dto.medicationReminders;
    if (dto.quietHours === null) {
      data.quietStartMin = null;
      data.quietEndMin = null;
    } else if (dto.quietHours) {
      const s = parseHm(dto.quietHours.start);
      const e = parseHm(dto.quietHours.end);
      if (s === e)
        throw new BadRequestException('quiet hours start and end must differ');
      data.quietStartMin = s;
      data.quietEndMin = e;
    }
    const row = await this.prisma.notificationPref.upsert({
      where: { userId },
      create: { userId, ...data },
      update: data,
    });
    return toView(row);
  }
}
