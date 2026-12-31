import { SystemAdminMaintenanceService } from './system-admin.maintenance.service';
import { AppointmentRemindersService } from '../appointments/appointment-reminders.service';

const marker = (mode: string | null, table = true) =>
  jest.fn(async (strings: TemplateStringsArray) => {
    const q = strings.join('?');
    if (q.includes('to_regclass')) return [{ ok: table }];
    return mode === null ? [] : [{ mode }];
  });

function service(mode: string | null, table = true, rows: any[] = []) {
  const prisma: any = {
    $queryRaw: marker(mode, table),
    appointment: { findMany: jest.fn(async () => rows) },
  };
  return new SystemAdminMaintenanceService(prisma, {} as any, {} as any);
}

describe('GET /system-admin/time-mode (service)', () => {
  it('reports a matching TRUE_UTC deployment with the next appointments as times only', async () => {
    const r = await service('TRUE_UTC', true, [
      { date: new Date('2030-03-12T22:30:00Z'), id: 'secret', patientId: 'p' },
    ]).getTimeMode({ APPOINTMENT_TIME_MODE: 'TRUE_UTC' });
    expect(r).toMatchObject({
      envMode: 'TRUE_UTC',
      dataMode: 'TRUE_UTC',
      match: true,
      markerPresent: true,
    });
    expect(r.nextAppointments).toEqual([
      {
        storedDate: '2030-03-12T22:30:00.000Z',
        startsAt: '2030-03-12T22:30:00.000Z',
        localDate: '2030-03-13',
        localTime: '00:30',
      },
    ]);
    expect(JSON.stringify(r)).not.toMatch(/secret|patientId/);
  });

  it('flags a mismatch (mode flipped before the data) and treats no marker as WALL_AS_UTC', async () => {
    const half = await service(null).getTimeMode({
      APPOINTMENT_TIME_MODE: 'TRUE_UTC',
    });
    expect(half).toMatchObject({
      dataMode: 'WALL_AS_UTC',
      markerPresent: false,
      match: false,
    });
    expect(half.verdict).toMatch(/MISMATCH/);
    const fine = await service(null).getTimeMode({});
    expect(fine.match).toBe(true);
  });

  it('says unknown when the marker table does not exist yet', async () => {
    const r = await service(null, false).getTimeMode({});
    expect(r).toMatchObject({ dataMode: null, match: null });
  });

  it('reports the compatibility switches', async () => {
    const r = await service('TRUE_UTC').getTimeMode({
      APPOINTMENT_TIME_MODE: 'TRUE_UTC',
      APPOINTMENT_LEGACY_DATE_FIELD: 'true',
    });
    expect(r.compatibility).toEqual({
      legacyDateField: true,
      zBookingAsInstant: false,
    });
  });
});

describe('reminder job guard', () => {
  const NOW = new Date('2026-12-26T08:00:00Z');
  function svc(dataMode: string | null) {
    const prisma: any = {
      $queryRaw: marker(dataMode),
      appointment: { findMany: jest.fn(async () => []) },
    };
    return { s: new AppointmentRemindersService(prisma, {} as any), prisma };
  }
  const saved = process.env.APPOINTMENT_TIME_MODE;
  afterEach(() => {
    if (saved === undefined) delete process.env.APPOINTMENT_TIME_MODE;
    else process.env.APPOINTMENT_TIME_MODE = saved;
    delete process.env.APPOINTMENT_TIME_GUARD;
  });

  it('sends nothing and does not even query appointments while mode and data disagree', async () => {
    process.env.APPOINTMENT_TIME_MODE = 'TRUE_UTC';
    const { s, prisma } = svc('WALL_AS_UTC');
    expect(await s.run(NOW)).toEqual({ considered: 0, sent: 0 });
    expect(prisma.appointment.findMany).not.toHaveBeenCalled();
  });

  it('runs when they agree, and when the guard is switched off', async () => {
    process.env.APPOINTMENT_TIME_MODE = 'TRUE_UTC';
    const ok = svc('TRUE_UTC');
    await ok.s.run(NOW);
    expect(ok.prisma.appointment.findMany).toHaveBeenCalled();
    process.env.APPOINTMENT_TIME_GUARD = 'off';
    const off = svc('WALL_AS_UTC');
    await off.s.run(NOW);
    expect(off.prisma.appointment.findMany).toHaveBeenCalled();
  });
});
