/**
 * Minimal in-memory Prisma fake for tenant/authorization unit tests.
 * Honours equality, `{ in: [...] }` and `{ not }` predicates in `where`, so a
 * missing tenant predicate in production code makes a test fail.
 */
type Row = Record<string, any>;

function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([key, cond]) => {
    if (cond === undefined) return true;
    if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
      if ('in' in cond) return (cond.in as unknown[]).includes(row[key]);
      if ('not' in cond) return row[key] !== cond.not;
    }
    return row[key] === cond;
  });
}

export class FakeTable {
  constructor(public rows: Row[] = []) {}

  findFirst = async (args: { where?: Row } = {}) =>
    this.rows.find((r) => matches(r, args.where)) ?? null;
  findUnique = async (args: { where: Row }) =>
    this.rows.find((r) => matches(r, args.where)) ?? null;
  findMany = async (args: { where?: Row } = {}) =>
    this.rows.filter((r) => matches(r, args.where));
  create = async (args: { data: Row }) => {
    const row = { id: `new-${this.rows.length + 1}`, ...args.data };
    this.rows.push(row);
    return row;
  };
  updateMany = async (args: { where?: Row; data: Row }) => {
    const hit = this.rows.filter((r) => matches(r, args.where));
    hit.forEach((r) => Object.assign(r, args.data));
    return { count: hit.length };
  };
}

export function fakePrisma(
  seed: Record<string, Row[]>,
): Record<string, FakeTable> {
  const db: Record<string, FakeTable> = {};
  for (const [name, rows] of Object.entries(seed)) {
    db[name] = new FakeTable(rows.map((r) => ({ ...r })));
  }
  return new Proxy(db, {
    get: (t, p: string) => t[p] ?? (t[p] = new FakeTable()),
  });
}
