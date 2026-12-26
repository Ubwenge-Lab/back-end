// Pure helpers that turn environment variables into observability settings.
// No SDK imports here so they are trivially unit-testable.

import { resolveAppEnv } from '../config/env.validation';

type Env = Record<string, string | undefined>;

export function resolveAppEnvName(env: Env = process.env): string {
  return resolveAppEnv(env) ?? 'development';
}

export function parseRate(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 && n <= 1 ? n : fallback;
}

export function sentryTracesRate(env: Env = process.env): number {
  const appEnv = resolveAppEnvName(env);
  const fallback = appEnv === 'development' ? 1.0 : 0.1;
  return parseRate(env.SENTRY_TRACES_SAMPLE_RATE, fallback);
}

export function sentryProfilesRate(env: Env = process.env): number {
  return parseRate(env.SENTRY_PROFILES_SAMPLE_RATE, 0);
}

export function sentryRelease(env: Env = process.env): string | undefined {
  return env.SENTRY_RELEASE?.trim() || env.RENDER_GIT_COMMIT?.trim() || env.GIT_SHA?.trim() || undefined;
}

export function otelEnabled(env: Env = process.env): boolean {
  return !!env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim() && env.OTEL_SDK_DISABLED !== 'true';
}

/** Health probes are never traced. Matches /health/live and /api/health/ready etc. */
export const HEALTH_PATH = /^\/(api\/)?health(\/|$|\?)/;
