// src/logger/logging.interceptor.ts
// Global interceptor — logs every HTTP request/response with timing and correlation

import {
  Injectable,
  NestInterceptor,
  ExecutionContext,
  CallHandler,
  Logger,
} from '@nestjs/common';
import { Observable, tap } from 'rxjs';
import { Request, Response } from 'express';

// Only allowlisted metadata is ever logged. Request bodies, query strings, raw
// URLs (ids/queries can carry PII), headers and error messages are NEVER logged.
function routeTemplate(req: Request): string {
  const path = req.route?.path;
  return typeof path === 'string' ? `${req.baseUrl || ''}${path}` : 'unmatched';
}

@Injectable()
export class LoggingInterceptor implements NestInterceptor {
  private readonly logger = new Logger('HTTP');

  intercept(context: ExecutionContext, next: CallHandler): Observable<any> {
    if (context.getType() !== 'http') {
      return next.handle();
    }

    const req = context.switchToHttp().getRequest<Request>();
    // Probes hit every few seconds; keep them out of the request log.
    if (/^\/(api\/)?health(\/|$|\?)/.test(req.originalUrl || req.url || '')) {
      return next.handle();
    }
    const res = context.switchToHttp().getResponse<Response>();
    const { method } = req;
    const route = routeTemplate(req);
    const correlationId = req.correlationId || 'N/A';
    const user = (req as any).user;
    const userId = user?.sub || 'anonymous';
    const role = user?.role || 'n/a';
    const tenant = user?.hospitalId || 'n/a';
    const actor = `user=${userId} | role=${role} | tenant=${tenant}`;
    const startTime = Date.now();

    this.logger.log(`[REQ ${correlationId}] ${method} ${route} | ${actor}`);

    return next.handle().pipe(
      tap({
        next: () => {
          const durationMs = Date.now() - startTime;
          this.logger.log(
            `[RES ${correlationId}] ${method} ${route}` +
              ` | status=${res.statusCode} | durationMs=${durationMs} | ${actor}`,
          );
        },
        error: (error) => {
          const durationMs = Date.now() - startTime;
          const status = error?.status || error?.statusCode || 500;
          this.logger.error(
            `[RES ${correlationId}] ${method} ${route}` +
              ` | status=${status} | durationMs=${durationMs} | ${actor}` +
              ` | error=${error?.name || 'Error'}`,
          );
        },
      }),
    );
  }
}
