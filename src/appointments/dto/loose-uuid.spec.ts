import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { BookAppointmentDto } from './book-appointment.dto';

const base = {
  date: '2026-12-30T09:00:00.000Z',
  reason: 'Check-up',
};

describe('BookAppointmentDto doctorId', () => {
  it('accepts a seeded (version 0) UUID', async () => {
    const dto = plainToInstance(BookAppointmentDto, {
      ...base,
      doctorId: '00000000-0000-0000-0000-000000000042',
    });
    const errs = await validate(dto);
    expect(errs.filter((e) => e.property === 'doctorId')).toHaveLength(0);
  });

  it('rejects a non-UUID', async () => {
    const dto = plainToInstance(BookAppointmentDto, {
      ...base,
      doctorId: 'not-a-uuid',
    });
    const errs = await validate(dto);
    expect(errs.some((e) => e.property === 'doctorId')).toBe(true);
  });
});
