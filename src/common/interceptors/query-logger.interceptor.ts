import {
  Injectable,
  NestInterceptor,
  ExecutionContext,
  CallHandler,
  Logger,
} from '@nestjs/common';
import { Observable } from 'rxjs';
import { tap } from 'rxjs/operators';
import { pathOnly, redactString } from '../../observability/redact';

// Production threshold (Render → Supabase same region): 500ms
// Development threshold (localhost → remote Supabase): 2000ms
const SLOW_THRESHOLD_MS = process.env.NODE_ENV === 'production' ? 500 : 2000;

@Injectable()
export class QueryLoggerInterceptor implements NestInterceptor {
  private readonly logger = new Logger('QueryLogger');

  intercept(context: ExecutionContext, next: CallHandler): Observable<any> {
    const request = context.switchToHttp().getRequest();
    const { method } = request;
    const url = pathOnly(request.url);
    const rawUrl: string = request.url ?? '';
    // Health probes fire every few seconds; keep them out of the log.
    if (/^\/(api\/)?health(\/|$|\?)/.test(rawUrl)) return next.handle();
    const start = Date.now();

    return next.handle().pipe(
      tap({
        next: () => {
          const ms = Date.now() - start;
          // Per-request lines are already emitted (with the request id) by
          // LoggingInterceptor; here only slow requests surface at warn level.
          if (ms > SLOW_THRESHOLD_MS) {
            this.logger.warn(`${method} ${url} → ${ms}ms [SLOW]`);
          } else {
            this.logger.debug(`${method} ${url} → ${ms}ms`);
          }
        },
        error: (err) => {
          const ms = Date.now() - start;
          this.logger.error(
            `${method} ${url} → ${ms}ms [ERROR: ${redactString(String(err?.message ?? err))}]`,
          );
        },
      }),
    );
  }
}
