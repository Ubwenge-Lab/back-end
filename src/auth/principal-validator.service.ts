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
    opts: { checkVersion?: boolean; sessionId?: string } = {
      checkVersion: true,
    },
  ) {
    if (!userId) throw new UnauthorizedException();

    // The user lookup and the per-device session lookup are independent, so they run
    // concurrently (one round trip saved on every authenticated request). Nothing is
    // cached: every request still reads the current user, staff and session rows, so
    // logout, password change, deactivation and role/status changes take effect on the
    // very next request. Both failures map to the same generic 401 as before.
    const [user, session] = await Promise.all([
      this.prisma.user.findUnique({
        where: { id: userId },
        include: {
          staff: {
            select: {
              status: true,
              branch: { select: { branchStatus: true } },
            },
          },
          hospitalStaff: { select: { status: true } },
        },
      }),
      // Per-device session (`sid` claim): logging out deletes the row, which ends
      // this device's still-unexpired access token immediately. Tokens issued
      // before sessions existed carry no sid and are not checked.
      opts.sessionId
        ? this.prisma.authSession.findUnique({
            where: { id: opts.sessionId },
            select: { userId: true, expiresAt: true },
          })
        : Promise.resolve(null),
    ]);

    // One generic error for every reason: callers learn nothing about why.
    if (!user || user.isActive === false) throw new UnauthorizedException();

    if (
      opts.checkVersion !== false &&
      (tokenVersion ?? 0) !== user.tokenVersion
    ) {
      throw new UnauthorizedException();
    }

    if (opts.sessionId) {
      if (
        !session ||
        session.userId !== userId ||
        session.expiresAt < new Date()
      ) {
        throw new UnauthorizedException();
      }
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
