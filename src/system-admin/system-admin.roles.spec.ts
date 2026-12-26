import { Reflector } from '@nestjs/core';
import { Role } from '../common/constants/role.enum';
import { ROLES_KEY } from '../auth/decorators/roles.decorator';
import { SystemAdminController } from './system-admin.controller';

describe('SystemAdminController roles', () => {
  const reflector = new Reflector();
  const rolesFor = (handler: keyof SystemAdminController) =>
    reflector.getAllAndOverride<Role[]>(ROLES_KEY, [
      SystemAdminController.prototype[handler],
      SystemAdminController,
    ]);

  it('lets super admin read the dashboard stats', () => {
    expect(rolesFor('getDashboardStats')).toEqual(
      expect.arrayContaining([Role.SYSTEM_ADMIN, Role.SUPER_ADMIN]),
    );
  });

  it('keeps the user list system-admin only', () => {
    expect(rolesFor('getAllUsers')).toEqual([Role.SYSTEM_ADMIN]);
  });

  it('keeps the audit-log browser system-admin only (super admin excluded)', () => {
    expect(rolesFor('getAuditLogs')).toEqual([Role.SYSTEM_ADMIN]);
  });
});
