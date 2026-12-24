import 'reflect-metadata';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { ROLES_KEY } from '../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { SystemAdminController } from './system-admin.controller';

describe('system admin routes are guarded', () => {
  it('requires login and a role check on the whole controller', () => {
    const guards = Reflect.getMetadata(
      GUARDS_METADATA,
      SystemAdminController,
    ) as unknown[];
    expect(guards).toEqual(expect.arrayContaining([JwtAuthGuard, RolesGuard]));
  });

  it('the user list is SYSTEM_ADMIN only; stats are SYSTEM_ADMIN and SUPER_ADMIN', () => {
    const proto = SystemAdminController.prototype as any;
    expect(
      Reflect.getMetadata(ROLES_KEY, proto.getAllUsers) ??
        Reflect.getMetadata(ROLES_KEY, SystemAdminController),
    ).toEqual(['SYSTEM_ADMIN']);
    expect(Reflect.getMetadata(ROLES_KEY, proto.getDashboardStats)).toEqual([
      'SYSTEM_ADMIN',
      'SUPER_ADMIN',
    ]);
  });

  it('the users response never selects credentials', async () => {
    const { SystemAdminService } = await import('./system-admin.service');
    const findMany = jest.fn().mockResolvedValue([]);
    await new SystemAdminService({ user: { findMany } } as any).getAllUsers();
    const select = findMany.mock.calls[0][0].select;
    for (const k of [
      'password',
      'refreshToken',
      'verificationCode',
      'tokenVersion',
    ]) {
      expect(select).not.toHaveProperty(k);
    }
  });
});
