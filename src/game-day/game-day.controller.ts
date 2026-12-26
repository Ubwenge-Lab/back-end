import {
  Controller,
  Get,
  HttpCode,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { Role } from '../common/constants/role.enum';
import { AuditService } from '../audit/audit.service';
import { activeTraceId } from '../observability/trace-context';
import { GAME_DAY_PREFIX, MAX_BURST, MAX_SLOW_MS } from './game-day.config';
import { GameDayEnabledGuard } from './game-day.guard';
import { clampBurst, clampSlowMs, GameDayService } from './game-day.service';

const NOTE = `${GAME_DAY_PREFIX}: test traffic, no data was changed`;

/**
 * Safe failure triggers for the owner's training ("game day"). Registered only when
 * GAME_DAY_ENABLED=true and the environment is not production (see game-day.config.ts).
 * No route here reads or writes patient data.
 */
@ApiTags('System Admin (game day)')
@Controller('system-admin/game-day')
@UseGuards(GameDayEnabledGuard, JwtAuthGuard, RolesGuard)
@Roles(Role.SYSTEM_ADMIN)
@ApiBearerAuth()
export class GameDayController {
  constructor(
    private readonly svc: GameDayService,
    private readonly audit: AuditService,
  ) {}

  private async record(req: any, scenario: string, extra: Record<string, unknown> = {}) {
    await this.audit.log({
      actorId: req.user?.sub ?? req.user?.id,
      actorRole: req.user?.role,
      action: 'GAMEDAY_TEST',
      targetType: 'GAMEDAY',
      targetId: scenario,
      metadata: { scenario, ...extra },
    });
  }

  private base(req: Request, scenario: string, extra: Record<string, unknown> = {}) {
    return {
      gameDay: true,
      scenario,
      note: NOTE,
      correlationId: req.correlationId ?? null,
      traceId: activeTraceId() ?? null,
      ...extra,
    };
  }

  @Post('error-500')
  @HttpCode(200)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @ApiOperation({
    summary:
      'GAMEDAY: throw one deliberate unexpected server error (500). Appears in Sentry, the 5xx metric, the audit log (HTTP_500) and the Discord 5xx summary. Also emails the admin alert, like any 500.',
  })
  async error500(@Req() req: any) {
    await this.record(req, 'error-500');
    return this.svc.boom();
  }

  @Post('slow')
  @HttpCode(200)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @ApiOperation({ summary: `GAMEDAY: answer after a delay (ms, 0 to ${MAX_SLOW_MS}) to feed the latency histogram` })
  @ApiQuery({ name: 'ms', required: false, description: `Delay in milliseconds, 0 to ${MAX_SLOW_MS} (default 2000)` })
  async slow(@Req() req: any, @Query('ms') ms?: string) {
    const delay = clampSlowMs(ms);
    await this.record(req, 'slow', { ms: delay });
    await this.svc.sleep(delay);
    return this.base(req, 'slow', { delayedMs: delay });
  }

  /**
   * Helper used by burst-5xx: a handled 500 answer (no exception, so no Sentry event, no email and
   * no HTTP_500 audit row; it still counts as a 5xx in the HTTP metrics).
   */
  @Post('handled-500')
  @Throttle({ default: { limit: 40, ttl: 60000 } })
  @ApiOperation({ summary: 'GAMEDAY: one handled 500 response (used by burst-5xx). Counts as a 5xx in metrics only.' })
  handled500(@Req() req: Request, @Res() res: Response) {
    res.status(500).json({
      statusCode: 500,
      message: `${GAME_DAY_PREFIX} handled 500 (test traffic)`,
      correlationId: req.correlationId ?? null,
    });
  }

  @Post('burst-5xx')
  @HttpCode(200)
  @Throttle({ default: { limit: 4, ttl: 60000 } })
  @ApiOperation({
    summary: `GAMEDAY: make up to ${MAX_BURST} handled 500 responses (the API calls itself on 127.0.0.1) to push the 5xx ratio`,
  })
  @ApiQuery({ name: 'count', required: false, description: `1 to ${MAX_BURST} (default 10)` })
  async burst(@Req() req: Request, @Query('count') count?: string) {
    const n = clampBurst(count);
    await this.record(req, 'burst-5xx', { count: n });
    const port = req.socket?.localPort;
    const auth = req.headers.authorization;
    let got500 = 0;
    let failed = 0;
    // Same prefix as this request (e.g. /api/...), only the last segment changes.
    const path = req.originalUrl.split('?')[0].replace(/burst-5xx\/?$/, 'handled-500');
    if (port && auth && path.endsWith('/handled-500')) {
      const parent = req.correlationId ?? 'gameday';
      for (let i = 1; i <= n; i++) {
        try {
          const r = await fetch(`http://127.0.0.1:${port}${path}`, {
            method: 'POST',
            headers: { authorization: auth, 'x-request-id': `${parent}-b${i}`.slice(0, 128) },
            signal: AbortSignal.timeout(5000),
          });
          if (r.status === 500) got500++;
          else failed++;
        } catch {
          failed++;
        }
      }
    } else {
      failed = n;
    }
    return this.base(req, 'burst-5xx', {
      requested: n,
      handled500: got500,
      failedToSend: failed,
      subRequestIds: `${req.correlationId ?? 'gameday'}-b1 ... -b${n}`,
    });
  }

  @Post('log-line')
  @HttpCode(200)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @ApiOperation({ summary: 'GAMEDAY: write one tagged error and one tagged warning log line (Loki; the error line may also show in Sentry)' })
  async logLine(@Req() req: any) {
    await this.record(req, 'log-line');
    this.svc.writeLogLines();
    return this.base(req, 'log-line', { wrote: ['error', 'warn'] });
  }

  @Post('job-failure')
  @HttpCode(200)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @ApiOperation({ summary: 'GAMEDAY: record one failed run of the harmless job "gameday-test-job" in job_runs (visible on Platform health)' })
  async jobFailure(@Req() req: any) {
    await this.record(req, 'job-failure');
    let recordedError: string | null = null;
    try {
      await this.svc.failingJob();
    } catch (e) {
      recordedError = e instanceof Error ? e.message : String(e);
    }
    return this.base(req, 'job-failure', { job: 'gameday-test-job', recordedError });
  }

  @Post('job-recover')
  @HttpCode(200)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @ApiOperation({ summary: 'GAMEDAY: record one successful run of "gameday-test-job" so Platform health goes back to green' })
  async jobRecover(@Req() req: any) {
    await this.record(req, 'job-recover');
    await this.svc.okJob();
    return this.base(req, 'job-recover', { job: 'gameday-test-job' });
  }

  @Get('whoami-trace')
  @Throttle({ default: { limit: 20, ttl: 60000 } })
  @ApiOperation({ summary: 'GAMEDAY: return the request id and trace id of this very call (practise the lookup)' })
  async whoami(@Req() req: any) {
    await this.record(req, 'whoami-trace');
    return this.base(req, 'whoami-trace');
  }
}
