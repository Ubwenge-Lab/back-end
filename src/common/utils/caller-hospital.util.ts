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

/**
 * True when the user is the doctor who issued the prescription, or staff/admin of the
 * hospital it was issued at. Used to guard actions taken on behalf of the patient
 * (dispatching to pharmacies, placing orders for a prescription).
 */
export async function isPrescriptionIssuerOrHospitalStaff(
  prisma: HospitalLookupClient,
  prescription: { doctorId: string | null; hospitalId: string | null },
  userId: string,
): Promise<boolean> {
  if (prescription.doctorId) {
    const doctor = await prisma.doctor.findFirst({
      where: { userId, id: prescription.doctorId },
      select: { hospitalId: true },
    });
    if (doctor) return true;
  }
  if (prescription.hospitalId) {
    const hospitalId = await findCallerHospitalId(prisma, userId);
    if (hospitalId && hospitalId === prescription.hospitalId) return true;
  }
  return false;
}

type PharmacyLookupClient = {
  pharmacy: { findUnique: (args: any) => Promise<{ id: string } | null> };
  branch: {
    findFirst: (
      args: any,
    ) => Promise<{ id: string; pharmacyId: string } | null>;
  };
  staff: {
    findUnique: (
      args: any,
    ) => Promise<{ branch: { id: string; pharmacyId: string } | null } | null>;
  };
};

/**
 * Pharmacy-side scope of a caller: the pharmacy owner covers the whole pharmacy; a
 * branch manager or staff member covers their own branch only. null = not pharmacy staff.
 */
export async function findPharmacyStaffScope(
  prisma: PharmacyLookupClient,
  userId: string,
): Promise<{ pharmacyId: string; branchId?: string } | null> {
  const pharmacy = await prisma.pharmacy.findUnique({
    where: { userId },
    select: { id: true },
  });
  if (pharmacy) return { pharmacyId: pharmacy.id };
  const managed = await prisma.branch.findFirst({
    where: { managerId: userId },
    select: { id: true, pharmacyId: true },
  });
  if (managed) return { pharmacyId: managed.pharmacyId, branchId: managed.id };
  const staff = await prisma.staff.findUnique({
    where: { userId },
    select: { branch: { select: { id: true, pharmacyId: true } } },
  });
  if (staff?.branch) {
    return { pharmacyId: staff.branch.pharmacyId, branchId: staff.branch.id };
  }
  return null;
}
