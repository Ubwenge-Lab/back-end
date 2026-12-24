import { ForbiddenException } from '@nestjs/common';

type HospitalLookupClient = {
  hospital: { findFirst: (args: any) => Promise<{ id: string } | null> };
  hospitalStaff: {
    findFirst: (args: any) => Promise<{ hospitalId: string } | null>;
  };
  doctor: {
    findFirst: (args: any) => Promise<{ hospitalId: string | null } | null>;
  };
};

/**
 * The hospital a staff caller belongs to: the hospital they own (HOSPITAL_ADMIN),
 * the one they are staff of (nurse, receptionist, technician) or the one a doctor
 * works at. Returns null when the caller has no hospital link.
 */
export async function findCallerHospitalId(
  prisma: HospitalLookupClient,
  userId: string,
): Promise<string | null> {
  const owned = await prisma.hospital.findFirst({
    where: { userId },
    select: { id: true },
  });
  if (owned) return owned.id;
  const staff = await prisma.hospitalStaff.findFirst({
    where: { userId },
    select: { hospitalId: true },
  });
  if (staff) return staff.hospitalId;
  const doctor = await prisma.doctor.findFirst({
    where: { userId },
    select: { hospitalId: true },
  });
  return doctor?.hospitalId ?? null;
}

/** Same as {@link findCallerHospitalId} but throws 403 when the caller has none. */
export async function requireCallerHospitalId(
  prisma: HospitalLookupClient,
  userId: string,
): Promise<string> {
  const id = await findCallerHospitalId(prisma, userId);
  if (!id) throw new ForbiddenException('You do not belong to a hospital');
  return id;
}
