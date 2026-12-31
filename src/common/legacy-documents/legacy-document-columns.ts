/**
 * Every database column that can hold a document as a base64 data URI (or, for diagnostic
 * results, an app-encrypted envelope of one). Each has a nullable sibling `<column>StorageKey`
 * that points at the object in DocumentStorage (R2 today). Reads prefer the key and fall back
 * to the legacy value; `scripts/migrate-legacy-documents.ts` fills the keys.
 *
 * `kind`:
 *  - file:  value is a `data:<mime>;base64,...` URI, stored as the decoded file
 *  - mixed: either a data URI or an encrypted envelope (`hex:hex`); an envelope is stored verbatim
 *           (opaque) so the existing read/decrypt logic keeps working unchanged
 *
 * Deliberately NOT here: Medication.imageUrl, Pharmacy.logoUrl, Doctor.signatureUrl (small,
 * widely listed images: a separate decision) and Referral.emrPdfFileUrl (a path, not a blob).
 */
export interface LegacyDocColumn {
  /** Prisma model name (e.g. Pharmacy). */
  model: string;
  /** Postgres table name. */
  table: string;
  column: string;
  kind: 'file' | 'mixed';
}

export const LEGACY_DOCUMENT_COLUMNS: readonly LegacyDocColumn[] = [
  { model: 'Hospital', table: 'hospitals', column: 'rdbCertificate', kind: 'file' },
  { model: 'Hospital', table: 'hospitals', column: 'pharmacyLicense', kind: 'file' },
  { model: 'Hospital', table: 'hospitals', column: 'businessRegistration', kind: 'file' },
  { model: 'Pharmacy', table: 'pharmacies', column: 'rdbCertificate', kind: 'file' },
  { model: 'Pharmacy', table: 'pharmacies', column: 'pharmacyLicense', kind: 'file' },
  { model: 'Pharmacy', table: 'pharmacies', column: 'businessRegistration', kind: 'file' },
  { model: 'Branch', table: 'branches', column: 'pharmacyLicense', kind: 'file' },
  { model: 'Branch', table: 'branches', column: 'licenseUrl', kind: 'file' },
  { model: 'Prescription', table: 'prescriptions', column: 'fileUrl', kind: 'file' },
  { model: 'Order', table: 'orders', column: 'prescriptionImageUrl', kind: 'file' },
  { model: 'DiagnosticOrder', table: 'diagnostic_orders', column: 'fileUrl', kind: 'mixed' },
  { model: 'LabResultRevision', table: 'lab_result_revisions', column: 'fileUrl', kind: 'mixed' },
  { model: 'LeaveRequest', table: 'leave_requests', column: 'attachmentUrl', kind: 'file' },
];

export const keyColumnFor = (column: string) => `${column}StorageKey`;

/** Field names that can carry a legacy document in any model (the guard test checks the schema). */
export const LEGACY_FIELD_NAMES: ReadonlySet<string> = new Set(
  LEGACY_DOCUMENT_COLUMNS.map((c) => c.column),
);

/** Content type used for an app-encrypted envelope stored verbatim. */
export const OPAQUE_CONTENT_TYPE = 'application/x-evuze-opaque';
