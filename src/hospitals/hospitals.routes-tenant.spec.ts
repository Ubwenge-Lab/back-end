import { CanActivate, ExecutionContext, INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import request from 'supertest';
import { HospitalsController } from './hospitals.controller';
import { HospitalsService } from './hospitals.service';
import { InvoicesService } from '../invoices/invoices.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { ROLES_KEY } from '../auth/decorators/roles.decorator';
import { fakePrisma } from '../common/testing/fake-prisma';

const RM = ['get', 'post', 'put', 'delete', 'patch'];

/** Test auth: token = "<userId>:<ROLE>". */
class FakeJwtGuard implements CanActivate {
  canActivate(ctx: ExecutionContext) {
    const req = ctx.switchToHttp().getRequest();
    const [sub, role] = String(req.headers.authorization ?? '').split(':');
    if (!sub || !role) return false;
    req.user = { sub, role };
    return true;
  }
}

function build() {
  const prisma: any = fakePrisma({
    hospital: [
      { id: 'H1', userId: 'admin1', status: 'APPROVED' },
      { id: 'H2', userId: 'admin2', status: 'APPROVED' },
      { id: 'H3', userId: 'admin3', status: 'PENDING' },
    ],
    doctor: [
      { id: 'D1', userId: 'doc1', hospitalId: 'H1' },
      { id: 'D2', userId: 'doc2', hospitalId: 'H2' },
    ],
    hospitalStaff: [
      { id: 'S1', userId: 'nurse1', hospitalId: 'H1', status: 'ACTIVE' },
      { id: 'S2', userId: 'nurse2', hospitalId: 'H2', status: 'ACTIVE' },
    ],
  });
  const hospitals: any = Object.create(HospitalsService.prototype);
  hospitals.prisma = prisma;
  const invoices: any = Object.create(InvoicesService.prototype);
  invoices.prisma = prisma;
  return { hospitals, invoices };
}

describe('HospitalsController :id routes enforce the tenant (regression, F-S3)', () => {
  let app: INestApplication;
  // every hospital-scoped route with its first non-patient, non-super-admin role
  const routes: { method: string; path: string; role: string; name: string }[] = [];

  beforeAll(async () => {
    const { hospitals, invoices } = build();
    const mod = await Test.createTestingModule({
      controllers: [HospitalsController],
      providers: [
        { provide: HospitalsService, useValue: hospitals },
        { provide: InvoicesService, useValue: invoices },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useClass(FakeJwtGuard)
      .overrideGuard(RolesGuard)
      .useValue({ canActivate: () => true }) // role gating is not under test here
      .compile();
    app = mod.createNestApplication();
    await app.init();

    const proto = HospitalsController.prototype as any;
    for (const name of Object.getOwnPropertyNames(proto)) {
      if (name === 'constructor') continue;
      const fn = proto[name];
      const path: string | undefined = Reflect.getMetadata(PATH_METADATA, fn);
      const m: number | undefined = Reflect.getMetadata(METHOD_METADATA, fn);
      if (path === undefined || m === undefined || !path.startsWith(':id')) continue;
      const roles: string[] = Reflect.getMetadata(ROLES_KEY, fn) ?? [];
      // PATIENT-readable browse routes (hospital profile, doctor list for
      // booking) are intentionally cross-hospital for patients.
      const role =
        roles.find((r) => !['PATIENT', 'SUPER_ADMIN', 'SYSTEM_ADMIN'].includes(r)) ??
        'HOSPITAL_ADMIN';
      if (name === 'findOne') continue; // public hospital profile
      routes.push({
        method: RM[m],
        path: '/hospitals/' + path.replace(':id', 'H1').replace(/:\w+/g, 'X1'),
        role,
        name,
      });
    }
  });
  afterAll(async () => app?.close());

  it('discovers the hospital-scoped routes (guards against the loop silently testing nothing)', () => {
    expect(routes.length).toBeGreaterThanOrEqual(35);
    expect(routes.map((r) => r.name)).toEqual(
      expect.arrayContaining(['getDrugStock', 'updateDrugStock', 'findDoctors', 'getDepartments']),
    );
  });

  it.each([
    ['foreign hospital admin', 'admin2'],
    ['foreign doctor', 'doc2'],
    ['foreign nurse/staff', 'nurse2'],
  ])('%s gets 403/404 on EVERY other-hospital route', async (_label, user) => {
    const failures: string[] = [];
    for (const r of routes) {
      const res = await (request(app.getHttpServer()) as any)[r.method](r.path)
        .set('Authorization', `${user}:${r.role}`)
        .send({});
      if (![403, 404].includes(res.status)) {
        failures.push(`${r.method.toUpperCase()} ${r.path} (${r.name}) -> ${res.status}`);
      }
    }
    expect(failures).toEqual([]);
  });

  it('positive control: the owning admin is NOT refused on drug-stock', async () => {
    const res = await request(app.getHttpServer())
      .get('/hospitals/H1/drug-stock')
      .set('Authorization', 'admin1:HOSPITAL_ADMIN');
    expect(res.status).toBe(200);
  });

  it('a patient can still browse any hospital doctors (booking flow)', async () => {
    const res = await request(app.getHttpServer())
      .get('/hospitals/H1/doctors')
      .set('Authorization', 'pat1:PATIENT');
    expect(res.status).toBe(200);
  });

  it('a patient gets 404 for the doctors of an unapproved hospital', async () => {
    const res = await request(app.getHttpServer())
      .get('/hospitals/H3/doctors')
      .set('Authorization', 'pat1:PATIENT');
    expect(res.status).toBe(404);
  });

  it('a foreign admin cannot PATCH another hospital drug stock', async () => {
    const res = await request(app.getHttpServer())
      .patch('/hospitals/H1/drug-stock/X1')
      .set('Authorization', 'admin2:HOSPITAL_ADMIN')
      .send({ qtyOnHand: 1 });
    expect(res.status).toBe(403);
  });
});
