import { PrescriptionsService } from './prescriptions.service';

/**
 * Fake prisma whose updateMany honours `refillsRemaining: { gt: 0 }`. If the
 * service reverts to read-then-unconditional-decrement, the concurrent test
 * drives refillsRemaining negative and fails.
 */
function setup(refills: number) {
  const rx: any = {
    id: 'rx1',
    patientId: 'pat1',
    doctorId: 'd1',
    doctor: { licenseNumber: 'LIC' },
    patient: { userId: 'u', firstName: 'A', lastName: 'B' },
    prescriptionMedications: [{ medicationName: 'X', dosage: '1', quantity: 1 }],
    refillsAllowed: 2,
    refillsRemaining: refills,
    createdAt: new Date(),
    verificationHash: '',
  };
  const prisma: any = {
    prescription: {
      findUnique: async () => ({ ...rx }),
      update: async ({ data }: any) => {
        rx.refillsRemaining -= data.refillsRemaining.decrement;
        return { ...rx };
      },
      updateMany: async ({ where, data }: any) => {
        if (rx.id !== where.id) return { count: 0 };
        if (where.refillsRemaining?.gt != null && !(rx.refillsRemaining > where.refillsRemaining.gt)) {
          return { count: 0 };
        }
        rx.refillsRemaining -= data.refillsRemaining.decrement;
        return { count: 1 };
      },
    },
  };
  const service = new PrescriptionsService(
    prisma, {} as any, {} as any, {} as any,
    { get: () => 'secret' } as any, {} as any, {} as any, {} as any, {} as any, {} as any,
  );
  rx.verificationHash = (service as any).generatePrescriptionHash(
    'LIC', 'pat1', [{ name: 'X', dosage: '1', quantity: 1 }], rx.createdAt,
  );
  return { rx, service };
}

describe('verifyPrescription refill race', () => {
  it('consumes one refill sequentially and then reports FILLED', async () => {
    const { rx, service } = setup(1);
    expect((await service.verifyPrescription({ id: 'rx1' })).status).toBe('VALID');
    expect((await service.verifyPrescription({ id: 'rx1' })).status).toBe('FILLED');
    expect(rx.refillsRemaining).toBe(0);
  });

  it('concurrent scans of a 1-refill prescription: exactly one VALID, never negative', async () => {
    const { rx, service } = setup(1);
    const res = await Promise.all(
      Array.from({ length: 5 }, () => service.verifyPrescription({ id: 'rx1' })),
    );
    expect(res.filter((r) => r.status === 'VALID')).toHaveLength(1);
    expect(res.filter((r) => r.status === 'FILLED')).toHaveLength(4);
    expect(rx.refillsRemaining).toBe(0);
  });

  it('two concurrent scans with 2 refills consume exactly 2', async () => {
    const { rx, service } = setup(2);
    const res = await Promise.all([
      service.verifyPrescription({ id: 'rx1' }),
      service.verifyPrescription({ id: 'rx1' }),
      service.verifyPrescription({ id: 'rx1' }),
    ]);
    expect(res.filter((r) => r.status === 'VALID')).toHaveLength(2);
    expect(rx.refillsRemaining).toBe(0);
  });
});
