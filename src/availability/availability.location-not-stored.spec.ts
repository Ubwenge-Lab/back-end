import { AvailabilityService } from './availability.service';

describe('PATCH /availability/location never persists coordinates', () => {
  it('writes nothing and does not echo coordinates, with or without consent', () => {
    const prisma = {
      patient: {
        update: jest.fn(),
        updateMany: jest.fn(),
        findFirst: jest.fn(),
      },
      user: { update: jest.fn() },
    };
    const svc = new AvailabilityService(prisma as any);
    for (const consent of [true, false, undefined]) {
      const out = svc.storeLocation('u1', { lat: -1.95, lng: 30.06, consent });
      expect(out.stored).toBe(false);
      expect(JSON.stringify(out)).not.toMatch(/-1\.95|30\.06/);
    }
    expect(prisma.patient.update).not.toHaveBeenCalled();
    expect(prisma.patient.updateMany).not.toHaveBeenCalled();
    expect(prisma.user.update).not.toHaveBeenCalled();
  });
});
