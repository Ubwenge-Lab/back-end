import { Injectable, UnauthorizedException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

/**
 * Daybreak H (disabled-account JWT persistence): the single place that decides
 * whether the principal behind a token may still act. Used by the access-token
 * strategy, the refresh-token strategy and refreshTokens(), so a deactivated
 * account cannot keep, or mint, sessions.
 *
 * Mirrors the hard blocks login() already enforces (active user, ACTIVE staff,
 * ACTIVE hospital staff; a REJECTED branch ends live sessions), and adds a tokenVersion check
 * so a bump revokes every outstanding token even if the account is later
 * reactivated.
 */
@Injectable()
export class PrincipalValidator {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * @param tokenVersion the `tv` claim from the presented token. A token that
   *   predates this feature has no claim and counts as version 0. Pass
   *   `undefined` only where the token was already version-checked upstream.
   */
  async validate(
    userId: string | undefined,
    tokenVersion?: number | null,
    opts: { checkVersion?: boolean } = { checkVersion: true },
  ) {
    if (!userId) throw new UnauthorizedException();

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: {
        staff: { select: { status: true, branch: { select: { branchStatus: true } } } },
        hospitalStaff: { select: { status: true } },
      },
    });

    // One generic error for every reason: callers learn nothing about why.
    if (!user || user.isActive === false) throw new UnauthorizedException();

    if (opts.checkVersion !== false && (tokenVersion ?? 0) !== user.tokenVersion) {
      throw new UnauthorizedException();
    }

    // Branch status: login() requires APPROVED for NEW sessions. For LIVE
    // sessions only a REJECTED branch ends them; a branch that drops to
    // PENDING (e.g. licence re-upload) must not lock out staff mid-shift.
    if (
      user.staff &&
      (user.staff.status !== 'ACTIVE' ||
        user.staff.branch.branchStatus === 'REJECTED')
    ) {
      throw new UnauthorizedException();
    }

    if (user.hospitalStaff && user.hospitalStaff.status !== 'ACTIVE') {
      throw new UnauthorizedException();
    }

    return user;
  }
}
