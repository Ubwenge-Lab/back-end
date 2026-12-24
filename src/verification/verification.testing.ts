import { VerificationService } from './verification.service';
import { VerificationReviewService } from './verification-review.service';
import { InMemoryDocumentStorage } from './storage/in-memory-document-storage';

type Row = Record<string, any>;
const eq = (r: Row, w: Row = {}) =>
  Object.entries(w).every(([k, c]) => {
    if (c && typeof c === 'object' && !(c instanceof Date) && 'in' in c) return c.in.includes(r[k]);
    if (c && typeof c === 'object' && !(c instanceof Date) && 'lte' in c) return r[k] != null && r[k] <= c.lte;
    return r[k] === c;
  });
export function table(rows: Row[] = [], autoId = false) {
  let n = 0;
  const t: any = {
    rows,
    findFirst: async (a: any = {}) => rows.find((r) => eq(r, a.where)) ?? null,
    findUnique: async (a: any) => rows.find((r) => eq(r, a.where)) ?? null,
    findMany: async (a: any = {}) => {
      let out = rows.filter((r) => eq(r, a.where));
      if (a.orderBy) {
        out = [...out].sort(
          (x, y) =>
            (x.createdAt?.getTime?.() ?? 0) - (y.createdAt?.getTime?.() ?? 0) || String(x.id).localeCompare(String(y.id)),
        );
      }
      if (a.cursor) out = out.slice(out.findIndex((r) => r.id === a.cursor.id) + 1 - (a.skip ? 0 : 1));
      return a.take ? out.slice(0, a.take) : out;
    },
    updateMany: async (a: any) => {
      const hit = rows.filter((x) => eq(x, a.where));
      hit.forEach((h) => Object.assign(h, a.data));
      return { count: hit.length };
    },
    count: async (a: any = {}) => rows.filter((r) => eq(r, a.where)).length,
    create: async (a: any) => {
      const row = { id: autoId ? `gen-${++n}` : undefined, createdAt: new Date(Date.now() + n), reviewedAt: null, rejectionReason: null, ...a.data };
      rows.push(row);
      return row;
    },
    update: async (a: any) => {
      const r = rows.find((x) => eq(x, a.where))!;
      Object.assign(r, a.data);
      return r;
    },
    delete: async (a: any) => {
      const i = rows.findIndex((x) => eq(x, a.where));
      return rows.splice(i, 1)[0];
    },
    deleteMany: async (a: any) => {
      const hit = rows.filter((x) => eq(x, a.where));
      hit.forEach((h) => rows.splice(rows.indexOf(h), 1));
      return { count: hit.length };
    },
  };
  return t;
}

export const PDF = Buffer.from('%PDF-1.7 test document');
export const pdfFile = (b = PDF) => ({ buffer: b, size: b.length });

export function setup(opts: { configured?: boolean } = {}) {
  const pharmacies = table([
    { id: 'ph-A', userId: 'uA', name: 'A', status: 'PENDING', verificationStatus: 'UNVERIFIED', verificationReason: null },
    { id: 'ph-B', userId: 'uB', name: 'B', status: 'PENDING', verificationStatus: 'UNVERIFIED', verificationReason: null },
  ]);
  const hospitals = table([
    { id: 'h-1', userId: 'uH', name: 'H', status: 'PENDING', verificationStatus: 'UNVERIFIED', verificationReason: null },
  ]);
  const branches = table([
    {
      id: 'b-1', managerId: 'uM', pharmacyId: 'ph-A', name: 'Br', branchStatus: 'PENDING',
      verificationStatus: 'UNVERIFIED', verificationReason: null,
      pharmacy: { verificationStatus: 'UNVERIFIED', status: 'APPROVED' },
    },
  ]);
  const docs = table([], true);
  const prisma: any = {
    pharmacy: pharmacies, hospital: hospitals, branch: branches, verificationDocument: docs,
    $transaction: async (fn: any) => fn(prisma),
  };
  const storage = new InMemoryDocumentStorage(opts.configured ?? true);
  const audit: any = { log: jest.fn().mockResolvedValue(undefined) };
  const svc = new VerificationService(prisma, storage, audit);
  const notifications: any = { create: jest.fn().mockResolvedValue(null) };
  const review = new VerificationReviewService(prisma, svc, audit, notifications);
  return { svc, review, notifications, prisma, storage, audit, docs, pharmacies, hospitals, branches };
}
