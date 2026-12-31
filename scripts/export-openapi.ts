/**
 * Writes the OpenAPI document to a file, deterministically (keys sorted, stable formatting).
 *
 *   npm run openapi:export -- docs/openapi.json
 *
 * Builds the Nest application WITHOUT listening and WITHOUT calling init(), so no database,
 * Redis or network connection is opened. It still needs the usual env variables to be present
 * (throwaway values are fine, e.g. NODE_ENV=test with a dummy DATABASE_URL and JWT secrets).
 */
import './openapi-env';
import 'reflect-metadata';
import { mkdirSync, writeFileSync } from 'fs';
import { dirname, resolve } from 'path';
import { NestFactory } from '@nestjs/core';
import { SwaggerModule } from '@nestjs/swagger';
import { AppModule } from '../src/app.module';
import { buildOpenApiConfig } from '../src/openapi/openapi-config';

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => [k, sortKeys(v)]),
    );
  }
  return value;
}

async function main() {
  const out = process.argv[2];
  if (!out) {
    console.error('usage: npm run openapi:export -- <output.json>');
    process.exit(2);
  }
  const app = await NestFactory.create(AppModule, { logger: false });
  app.setGlobalPrefix('api', { exclude: ['/'] });
  const document = SwaggerModule.createDocument(app, buildOpenApiConfig());
  const target = resolve(out);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, JSON.stringify(sortKeys(document), null, 2) + '\n');
  const paths = Object.keys(document.paths).length;
  const ops = Object.values(document.paths).reduce((n, p) => n + Object.keys(p as object).length, 0);
  console.log(`openapi written: ${target} (${paths} paths, ${ops} operations)`);
  // Do not call app.close(): init() never ran, and some providers open handles at construction.
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
