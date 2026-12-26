import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import {
  DiscordPost,
  DiscordThrottle,
  LOGIN_FAILURE_ACTION,
  LoginFailureSummary,
  buildAuditPost,
  policyFromEnv,
} from './discord-policy';

/**
 * Low-urgency Discord feed. See discord-policy.ts: allow-listed event types only, no personal
 * data, de-duplication, a global gap and a hard hourly cap. Audit rows are unaffected.
 */
@Injectable()
export class DiscordService {
  private readonly logger = new Logger(DiscordService.name);
  private readonly webhookUrl: string | undefined;
  private readonly throttle: DiscordThrottle;
  private readonly loginSummary: LoginFailureSummary;

  constructor(private configService: ConfigService) {
    this.webhookUrl = this.configService.get<string>('DISCORD_WEBHOOK_URL');
    const cfg = policyFromEnv({
      DISCORD_DEDUPE_MINUTES: this.configService.get<string>('DISCORD_DEDUPE_MINUTES'),
      DISCORD_MAX_PER_HOUR: this.configService.get<string>('DISCORD_MAX_PER_HOUR'),
    });
    this.throttle = new DiscordThrottle(cfg);
    this.loginSummary = new LoginFailureSummary(cfg);
  }

  /** Called for every audit row. Decides whether anything is posted; never throws. */
  notifyAudit(row: { action: string; outcome?: string; metadata?: Record<string, unknown> }): void {
    if (!this.webhookUrl) return;
    try {
      const post =
        row.action === LOGIN_FAILURE_ACTION ? this.loginSummary.record() : buildAuditPost(row);
      if (post) void this.post(post);
    } catch {
      // The feed must never affect the request path.
    }
  }

  private async post(post: DiscordPost): Promise<void> {
    const decision = this.throttle.check(post.key);
    if (!decision.send) {
      this.logger.debug(`Discord post skipped (${decision.reason}): ${post.kind}`);
      return;
    }
    try {
      await axios.post(
        this.webhookUrl as string,
        {
          embeds: [
            {
              title: post.title,
              description: post.description,
              color: post.color,
              timestamp: new Date().toISOString(),
              fields: post.fields,
            },
          ],
        },
        { timeout: 5000 },
      );
    } catch (error) {
      // Message only: the axios error object carries the webhook URL (a secret).
      this.logger.warn(`Failed to send Discord webhook (${error instanceof Error ? error.name : 'error'})`);
    }
  }
}
