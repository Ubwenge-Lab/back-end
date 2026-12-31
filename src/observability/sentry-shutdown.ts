import { Injectable, OnApplicationShutdown } from '@nestjs/common';
import * as Sentry from '@sentry/nestjs';

/** Flushes queued Sentry events on SIGTERM/SIGINT (main.ts enables shutdown hooks). No-op when Sentry is off. */
@Injectable()
export class SentryShutdown implements OnApplicationShutdown {
  async onApplicationShutdown(): Promise<void> {
    if (!Sentry.getClient()) return;
    await Sentry.close(2000);
  }
}
