import { safeRequestLabel } from './safe-path';
import { activeTraceId } from '../../observability/trace-context';
import { escapeHtml, sanitizeErrorText, sanitizeStack } from './error-text';
import {
  Catch,
  ArgumentsHost,
  HttpStatus,
  HttpException,
  Logger,
} from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import { Response, Request } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { ConfigService } from '@nestjs/config';
import { EmailService } from '../../notifications/email.service';
import { AuditService } from '../../audit/audit.service';
import {
  captureServerError,
  shouldReportToSentry,
} from '../../observability/sentry-context';
import { reportSilentFailure } from '../../observability/silent-failure';

@Catch()
export class GlobalExceptionFilter extends BaseExceptionFilter {
  private readonly logger = new Logger('GlobalExceptionFilter');

  constructor(
    private readonly configService: ConfigService,
    private readonly emailService: EmailService,
    private readonly auditService: AuditService,
  ) {
    super();
  }

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    // Fall back to default BaseExceptionFilter if this is not an HTTP request context (e.g. WebSockets)
    if (!response || !request || typeof response.status !== 'function') {
      return super.catch(exception, host);
    }

    // The id the correlation middleware put on the request and in the x-request-id response
    // header; it is also the Sentry `requestId` tag and the audit correlation id.
    const correlationId = request.correlationId ?? uuidv4();

    const status =
      exception instanceof HttpException
        ? exception.getStatus()
        : HttpStatus.INTERNAL_SERVER_ERROR;

    let clientMessage: any =
      'An unexpected error occurred. Please contact support.';
    if (exception instanceof HttpException) {
      const exceptionResponse = exception.getResponse();
      if (typeof exceptionResponse === 'object' && exceptionResponse !== null) {
        // If it's a validation error array, join it nicely, else extract the message
        const msg = (exceptionResponse as any).message;
        clientMessage = Array.isArray(msg)
          ? msg.join(', ')
          : msg || exceptionResponse;
      } else {
        clientMessage = exceptionResponse;
      }
    }

    const errorStack =
      exception instanceof Error ? exception.stack : String(exception);
    const errorMessage =
      exception instanceof Error ? exception.message : String(exception);

    if (status >= 500) {
      this.logger.error(
        `[Error-Trace] Correlation ID: ${correlationId} | Path: ${safeRequestLabel(request)}\n` +
          `Message: ${errorMessage}\n` +
          `Stack: ${errorStack}`,
      );
    } else {
      // Expected client errors (401/403/404/422...): one line, no stack.
      this.logger.warn(
        `[${status}] ${request.method} ${safeRequestLabel(request)} | Correlation ID: ${correlationId}`,
      );
    }

    // Only 5xx / unexpected exceptions reach Sentry (4xx are expected client errors).
    if (shouldReportToSentry(exception, status)) {
      captureServerError(
        exception,
        request as unknown as { user?: { sub?: unknown; role?: unknown } },
        correlationId,
        safeRequestLabel(request),
      );
    }

    if (status === HttpStatus.INTERNAL_SERVER_ERROR) {
      // Local audit trail (System Admin "God's eye" tab)
      this.auditService
        .log({
          action: 'HTTP_500',
          targetType: 'Request',
          targetId: correlationId,
          outcome: 'FAILURE',
          metadata: {
            path: safeRequestLabel(request),
            message: sanitizeErrorText(errorMessage),
            stack: errorStack ? sanitizeStack(errorStack) : undefined,
            traceId: activeTraceId(),
          },
        })
        .catch(() => undefined);

      this.sendEmailAlert({
        correlationId,
        path: safeRequestLabel(request),
        message: sanitizeErrorText(errorMessage),
        stack: errorStack
          ? sanitizeStack(errorStack)
          : 'No stack trace available.',
      }).catch((err) => {
        this.logger.warn(`Failed to send email alert: ${err.message}`);
        reportSilentFailure('email', 'error-alert', err);
      });
    }

    // Optional machine-readable extras an exception may carry (stable error code, retry hints).
    const extras: Record<string, unknown> = {};
    if (exception instanceof HttpException) {
      const r = exception.getResponse();
      if (typeof r === 'object' && r !== null) {
        const o = r as Record<string, unknown>;
        if (typeof o.code === 'string') extras.code = o.code;
        if (typeof o.retryAfterSeconds === 'number')
          extras.retryAfterSeconds = o.retryAfterSeconds;
        if (typeof o.attemptsRemaining === 'number')
          extras.attemptsRemaining = o.attemptsRemaining;
        if (status === HttpStatus.TOO_MANY_REQUESTS && typeof o.retryAfterSeconds === 'number')
          response.setHeader?.('Retry-After', String(o.retryAfterSeconds));
      }
    }

    response.status(status).json({
      statusCode: status,
      ...extras,
      message:
        typeof clientMessage === 'string'
          ? clientMessage
          : JSON.stringify(clientMessage),
      timestamp: new Date().toISOString(),
      path: request.url,
      correlationId,
    });
  }

  /**
   * Reuses the system's existing EmailService to notify the admin about the 500 error
   */
  private async sendEmailAlert(details: {
    correlationId: string;
    path: string;
    message: string;
    stack: string;
  }) {
    const appName =
      this.configService.get<string>('RESEND_FROM_NAME') || 'E-Vuze Healthcare';
    // FRONTEND_URL may list several origins; the button takes the first, escaped.
    const actionUrl = escapeHtml(
      (
        this.configService.get<string>('FRONTEND_URL') ||
        'http://localhost:3000'
      )
        .split(',')[0]
        .trim(),
    );

    const title = ` [${escapeHtml(appName)}] Critical System Error [500]`;
    const htmlMessage = `
      <div style="font-family:'Segoe UI',Arial,sans-serif;color:#334155;line-height:1.6;">
        <h2 style="color:#e11d48;margin:0 0 16px;font-size:20px;border-bottom:2px solid #fee2e2;padding-bottom:8px;">
          Critical Internal Server Error Caught
        </h2>
        <p style="margin:0 0 16px;font-size:14px;">
          An unexpected crash occurred on the <strong>${escapeHtml(appName)}</strong> backend. Use the diagnostics below to troubleshoot.
        </p>
        <table style="width:100%;border-collapse:collapse;margin-bottom:20px;">
          <tr>
            <td style="padding:8px 0;font-weight:bold;color:#475569;width:150px;">Endpoint Path:</td>
            <td style="padding:8px 0;font-family:monospace;color:#0f172a;">${escapeHtml(details.path)}</td>
          </tr>
          <tr>
            <td style="padding:8px 0;font-weight:bold;color:#475569;">Correlation ID:</td>
            <td style="padding:8px 0;font-family:monospace;color:#0f172a;background:#f8fafc;padding-left:6px;border-radius:4px;">
              ${escapeHtml(details.correlationId)}
            </td>
          </tr>
          <tr>
            <td style="padding:8px 0;font-weight:bold;color:#475569;">Error Message:</td>
            <td style="padding:8px 0;color:#e11d48;font-weight:500;">${escapeHtml(details.message)}</td>
          </tr>
        </table>
        
        <h3 style="color:#475569;font-size:15px;margin:24px 0 8px;">Stack Trace (Developers Only)</h3>
        <pre style="background:#0f172a;color:#cbd5e1;padding:16px;border-radius:8px;font-family:Consolas,monospace;font-size:12px;max-height:350px;overflow:auto;line-height:1.4;">
${escapeHtml(details.stack)}
        </pre>
      </div>
    `;

    // Send the alert using the pre-existing EmailService.
    // Under the hood, this automatically emails whoever is listed as SUPER_ADMIN_EMAIL in the env!
    await this.emailService.sendSuperAdminAlert(
      title,
      htmlMessage,
      'Go to Dashboard',
      actionUrl,
    );
  }
}
