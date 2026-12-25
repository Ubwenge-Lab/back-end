import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import {
  KIGALI_TZ,
  KIGALI_OFFSET_ISO,
  appointmentWall,
  dayOfWeekOfDate,
  storedFromWall,
} from '../../common/time/kigali';

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

function addMinutesHHmm(t: string, minutes: number): string {
  const [h, m] = t.split(':').map(Number);
  const total = h * 60 + m + minutes;
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

@Injectable()
export class AvailabilityService {
  constructor(private prisma: PrismaService) {}

  async calculateSlots(doctorId: string, dateStr: string) {
    // 1. Day of week of the calendar date (0 = Sunday). Schedules are Kigali wall clock.
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(dateStr) ||
      Number.isNaN(Date.parse(dateStr))
    ) {
      return {
        doctorId,
        date: dateStr,
        timeZone: KIGALI_TZ,
        utcOffset: KIGALI_OFFSET_ISO,
        slots: [],
      };
    }
    const dayOfWeek = dayOfWeekOfDate(dateStr);
    const meta = { timeZone: KIGALI_TZ, utcOffset: KIGALI_OFFSET_ISO };

    // 2. Fetch the doctor's working hours for this specific day
    const schedules = await this.prisma.doctorSchedule.findMany({
      where: {
        doctorId,
        dayOfWeek,
      },
    });

    if (!schedules.length) {
      return { doctorId, date: dateStr, ...meta, slots: [] };
    }

    // 3. Fetch all non-cancelled appointments for this doctor on this Kigali day
    const appointments = await this.prisma.appointment.findMany({
      where: {
        doctorId,
        date: {
          gte: storedFromWall(dateStr, '00:00:00.000'),
          lte: storedFromWall(dateStr, '23:59:59.999'),
        },
        status: { not: 'CANCELLED' },
      },
      select: { date: true },
    });

    // Kigali wall-clock HH:mm of each booked appointment
    const bookedTimes = appointments.map(
      (app) => appointmentWall(app.date).time,
    );

    const availableSlots: string[] = [];

    // 4. Generate 30-minute slots for each shift (e.g. 08:00 - 12:00, 13:00 - 17:00)
    for (const shift of schedules) {
      if (!HHMM.test(shift.startTime) || !HHMM.test(shift.endTime)) continue;
      for (
        let t = shift.startTime;
        t < shift.endTime;
        t = addMinutesHHmm(t, 30)
      ) {
        if (!bookedTimes.includes(t)) availableSlots.push(t);
      }
    }

    return {
      doctorId,
      date: dateStr,
      ...meta,
      slots: availableSlots.sort(),
    };
  }
}
