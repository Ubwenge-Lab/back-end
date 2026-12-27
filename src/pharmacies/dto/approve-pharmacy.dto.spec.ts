import { ValidationPipe } from '@nestjs/common';
import { ApprovePharmacyDto } from './approve-pharmacy.dto';

describe('ApprovePharmacyDto', () => {
  const pipe = new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
  });
  const run = (value: unknown) =>
    pipe.transform(value, { type: 'body', metatype: ApprovePharmacyDto });

  it('accepts real booleans', async () => {
    await expect(
      run({ approved: false, rejectionReason: 'x' }),
    ).resolves.toBeTruthy();
    await expect(run({ approved: true })).resolves.toBeTruthy();
  });

  it.each(['false', 'true', 0, 1, null, undefined, {}])(
    'rejects non-boolean approved (%p)',
    async (v) => {
      await expect(run({ approved: v })).rejects.toBeDefined();
    },
  );

  it('rejects unknown fields', async () => {
    await expect(run({ approved: true, extra: 1 })).rejects.toBeDefined();
  });
});
