import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { HospitalIssuePrescriptionDto } from './hospital-issue-prescription.dto';

const make = (instructions?: unknown) =>
  plainToInstance(HospitalIssuePrescriptionDto, {
    appointmentId: 'a1',
    medications: [
      {
        name: 'X',
        dosage: '1',
        frequency: 'daily',
        duration: '5 days',
        instructions,
      },
    ],
  });

describe('hospital-issue per-line instructions', () => {
  it('is optional', async () => {
    expect(await validate(make())).toHaveLength(0);
  });
  it('trims and strips control characters, keeps newlines', async () => {
    const dto = make('  After\u0000 meals\u0007.\r\nDrink water\t well.  ');
    expect(await validate(dto)).toHaveLength(0);
    expect(dto.medications[0].instructions).toBe(
      'After meals.\nDrink water  well.',
    );
  });
  it('blank becomes absent', async () => {
    const dto = make('   \u0001  ');
    expect(await validate(dto)).toHaveLength(0);
    expect(dto.medications[0].instructions).toBeUndefined();
  });
  it('accepts exactly 500, rejects 501', async () => {
    expect(await validate(make('a'.repeat(500)))).toHaveLength(0);
    expect((await validate(make('a'.repeat(501)))).length).toBeGreaterThan(0);
  });
  it('rejects HTML but allows comparison signs', async () => {
    expect((await validate(make('<b>take</b> it'))).length).toBeGreaterThan(0);
    expect(
      (await validate(make('<script>alert(1)</script>'))).length,
    ).toBeGreaterThan(0);
    expect(
      await validate(make('Space doses > 4 hours apart, if BP < 140')),
    ).toHaveLength(0);
  });
  it('rejects non-strings', async () => {
    expect((await validate(make(42))).length).toBeGreaterThan(0);
  });
});
