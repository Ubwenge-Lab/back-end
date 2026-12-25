import { AppointmentsService } from './appointments.service';
import { appointmentInstant } from '../common/time/kigali';
import {
  telemedicineWindow,
  withTelemedicineWindow,
} from './video/video-provider';

const online = {
  id: 'a1',
  patientId: 'p1',
  type: 'ONLINE',
  date: new Date('2026-12-30T10:00:00.000Z'),
};
const physical = {
  id: 'a2',
  patientId: 'p1',
  type: 'PHYSICAL',
  date: new Date('2026-12-30T11:00:00.000Z'),
};

function make(rows: any[]) {
  const prisma: any = {
    patient: { findUnique: async () => ({ id: 'p1' }) },
    appointment: {
      findMany: async () => rows,
      findUnique: async ({ where }: any) =>
        rows.find((r) => r.id === where.id) ?? null,
    },
  };
  return new (AppointmentsService as any)(
    prisma,
    {},
    {},
    {},
  ) as AppointmentsService;
}

describe('appointments telemedicine window (additive)', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env.TELEMEDICINE_OPEN_BEFORE_MIN =
      saved.TELEMEDICINE_OPEN_BEFORE_MIN;
    process.env.TELEMEDICINE_CLOSE_AFTER_MIN =
      saved.TELEMEDICINE_CLOSE_AFTER_MIN;
    if (saved.TELEMEDICINE_OPEN_BEFORE_MIN === undefined)
      delete process.env.TELEMEDICINE_OPEN_BEFORE_MIN;
    if (saved.TELEMEDICINE_CLOSE_AFTER_MIN === undefined)
      delete process.env.TELEMEDICINE_CLOSE_AFTER_MIN;
  });

  it('list: ONLINE items get telemedicine {opensAt, closesAt}; others are unchanged', async () => {
    const out: any[] = await make([online, physical]).findAll('u1', 'PATIENT');
    expect(out[0].telemedicine).toEqual({
      opensAt: '2026-12-30T07:45:00.000Z',
      closesAt: '2026-12-30T09:30:00.000Z',
    });
    // stored 10:00Z is the 10:00 Kigali wall clock (real start 08:00Z); the helper fields say so
    expect(out[0]).toMatchObject({
      localTime: '10:00',
      startsAt: '2026-12-30T08:00:00.000Z',
      timeZone: 'Africa/Kigali',
    });
    expect('telemedicine' in out[1]).toBe(false);
  });

  it('detail: ONLINE gets the window, and it honours the env override', async () => {
    process.env.TELEMEDICINE_OPEN_BEFORE_MIN = '30';
    process.env.TELEMEDICINE_CLOSE_AFTER_MIN = '60';
    const out: any = await make([online]).findOne('a1', 'u1', 'PATIENT');
    expect(out.telemedicine).toEqual({
      opensAt: '2026-12-30T07:30:00.000Z',
      closesAt: '2026-12-30T09:00:00.000Z',
    });
  });

  it('is the same window the room endpoint uses', () => {
    const w = telemedicineWindow(appointmentInstant(online.date));
    const t = withTelemedicineWindow(online) as any;
    expect(t.telemedicine).toEqual({
      opensAt: w.opensAt.toISOString(),
      closesAt: w.closesAt.toISOString(),
    });
  });

  it('does not mutate the input and ignores a missing date', () => {
    const copy = { ...online };
    withTelemedicineWindow(copy);
    expect('telemedicine' in copy).toBe(false);
    expect(withTelemedicineWindow({ type: 'ONLINE', date: null })).toEqual({
      type: 'ONLINE',
      date: null,
    });
  });
});
