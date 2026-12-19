import { readFileSync } from 'fs';
import { join } from 'path';

/**
 * Regression guard: appointment responses reach patients, so the doctor's User row must be
 * narrowed with `select`, never fully included (it holds password / refreshToken hashes).
 */
const doctorsSrc = readFileSync(
  join(__dirname, '../doctors/doctors.service.ts'),
  'utf8',
);

describe('doctor list responses do not expose secrets', () => {
  it('narrows the user relation with select', () => {
    const m = doctorsSrc.match(/const doctorInclude = \{([\s\S]*?)\n\};/);
    expect(m).not.toBeNull();
    expect(m![1]).toMatch(/user:\s*\{\s*(\/\/[^\n]*\n\s*)?select:/);
    expect(m![1].replace(/\/\/.*$/gm, '')).not.toMatch(
      /password|refreshToken|verificationCode/,
    );
  });
});

describe('appointment responses do not expose the doctor user row', () => {
  const src = readFileSync(join(__dirname, 'appointments.service.ts'), 'utf8');

  it('never includes the whole user relation', () => {
    expect(src).not.toMatch(/user:\s*\{\s*include:/);
    expect(src).not.toMatch(/user:\s*true/);
  });

  it('uses the shared narrow select, which has no secret fields', () => {
    const m = src.match(/const doctorUserSelect = \{([\s\S]*?)\} as const;/);
    expect(m).not.toBeNull();
    for (const secret of [
      'password',
      'refreshToken',
      'verificationCode',
      'email',
      'phone',
    ]) {
      expect(m![1]).not.toContain(secret);
    }
  });
});

describe('patient appointment responses hide private doctor fields', () => {
  const src = readFileSync(join(__dirname, 'appointments.service.ts'), 'utf8');
  it('routes the patient list, booking and cancel through withoutDoctorPrivate', () => {
    expect(src).toContain('.map(withoutDoctorPrivate)');
    expect(src).toContain(
      'staffView ? appointment : withoutDoctorPrivate(appointment)',
    );
    expect(src).toMatch(
      /return withoutDoctorPrivate\(\s*await this\.prisma\.appointment\.update/,
    );
  });
});

import { withoutDoctorPrivate } from './appointments.service';

describe('withoutDoctorPrivate', () => {
  it('drops licence number, phone and signature but keeps what a patient needs', () => {
    const out: any = withoutDoctorPrivate({
      id: 'a1',
      doctor: {
        id: 'd1',
        specialization: 'Cardiology',
        licenseNumber: 'RW-MED-1',
        phone: '07',
        signatureUrl: 'x',
        user: { hospitalStaff: { firstName: 'A', lastName: 'B' } },
      },
    });
    expect(out.doctor).toEqual({
      id: 'd1',
      specialization: 'Cardiology',
      user: { hospitalStaff: { firstName: 'A', lastName: 'B' } },
    });
    expect(out.id).toBe('a1');
  });
});
