import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { RegisterDeviceDto } from './dto/register-device.dto';

/** A user keeps at most this many device tokens; the least recently seen are dropped. */
export const MAX_DEVICES_PER_USER = 10;

/**
 * Push registration tokens. A token is a sending credential: nothing here returns it, and
 * every read/delete is scoped by the caller's userId.
 */
@Injectable()
export class DeviceTokensService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Register or refresh. Upsert by token: if the same physical token was last held by another
   * account (shared device), it now belongs to the signed-in user only.
   */
  async register(userId: string, dto: RegisterDeviceDto) {
    const locale = dto.locale ? dto.locale.toLowerCase() : null;
    const now = new Date();
    await this.prisma.deviceToken.upsert({
      where: { token: dto.token },
      create: {
        userId,
        token: dto.token,
        platform: dto.platform,
        appVersion: dto.appVersion ?? null,
        locale,
        lastSeenAt: now,
      },
      update: {
        userId,
        platform: dto.platform,
        appVersion: dto.appVersion ?? null,
        locale,
        lastSeenAt: now,
        revokedAt: null,
      },
    });
    await this.trimUser(userId);
    return { registered: true };
  }

  /** Sign-out of this device. Own tokens only; someone else's token looks like a missing one. */
  async remove(userId: string, token: string) {
    const res = await this.prisma.deviceToken.deleteMany({
      where: { token, userId },
    });
    if (res.count !== 1) throw new NotFoundException('Device not found');
    return { removed: true };
  }

  private async trimUser(userId: string) {
    const keep = await this.prisma.deviceToken.findMany({
      where: { userId },
      orderBy: { lastSeenAt: 'desc' },
      take: MAX_DEVICES_PER_USER,
      select: { id: true },
    });
    if (keep.length < MAX_DEVICES_PER_USER) return;
    await this.prisma.deviceToken.deleteMany({
      where: { userId, id: { notIn: keep.map((k) => k.id) } },
    });
  }
}
