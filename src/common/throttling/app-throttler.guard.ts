import { ExecutionContext, Injectable } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';
import type { ThrottlerRequest } from '@nestjs/throttler';
import { sha256 } from '@nestjs/throttler/dist/hash';
import { accountLimit } from './throttle.config';
import {
  extractIdentifier,
  isCredentialRoute,
  resolveTracker,
} from './throttle-tracker';

@Injectable()
export class AppThrottlerGuard extends ThrottlerGuard {
  protected getTracker(req: Record<string, any>): Promise<string> {
    return Promise.resolve(resolveTracker(req));
  }

  protected async handleRequest(props: ThrottlerRequest): Promise<boolean> {
    const { req } = this.getRequestResponse(props.context);
    const url = (req.originalUrl ?? req.url) as string | undefined;
    if (isCredentialRoute(url)) {
      const id = extractIdentifier(req.body);
      if (id) {
        // One account cannot be brute-forced by rotating IPs.
        const limit = Math.max(props.limit, accountLimit());
        const key = sha256(`acct-${props.throttler.name}-${props.context.getClass().name}-${id}`);
        const rec = await this.storageService.increment(
          key,
          props.ttl,
          limit,
          props.blockDuration,
          `acct-${props.throttler.name}`,
        );
        if (rec.isBlocked) {
          const res = this.getRequestResponse(props.context).res;
          res.header('Retry-After', rec.timeToBlockExpire);
          await this.throwThrottlingException(props.context as ExecutionContext, {
            limit,
            ttl: props.ttl,
            key,
            tracker: 'account',
            totalHits: rec.totalHits,
            timeToExpire: rec.timeToExpire,
            isBlocked: true,
            timeToBlockExpire: rec.timeToBlockExpire,
          });
        }
      }
    }
    return super.handleRequest(props);
  }
}
