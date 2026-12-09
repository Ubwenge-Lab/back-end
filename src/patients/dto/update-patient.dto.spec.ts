import { ArgumentMetadata, ValidationPipe } from '@nestjs/common';
import { UpdatePatientDto } from './update-patient.dto';

// Same options as src/main.ts.
const pipe = new ValidationPipe({
  whitelist: true,
  forbidNonWhitelisted: true,
  transform: true,
});
const meta: ArgumentMetadata = { type: 'body', metatype: UpdatePatientDto };

describe('UpdatePatientDto (Daybreak C4)', () => {
  it.each([0, 50, 100, 250, -10])(
    'rejects a patient-supplied insuranceCoverage of %p',
    async (insuranceCoverage) => {
      await expect(
        pipe.transform({ firstName: 'Eve', insuranceCoverage }, meta),
      ).rejects.toMatchObject({
        response: {
          message: expect.arrayContaining([
            'property insuranceCoverage should not exist',
          ]),
        },
      });
    },
  );

  it('still accepts self-declared policy details', async () => {
    const out = await pipe.transform(
      {
        insuranceProvider: 'RSSB',
        insurancePolicy: 'P-1',
        insuranceMemberId: 'M-1',
      },
      meta,
    );
    expect(out).toMatchObject({ insuranceProvider: 'RSSB' });
  });
});
