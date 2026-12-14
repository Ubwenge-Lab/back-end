# API contract (OpenAPI)

The backend publishes its contract as an OpenAPI 3 document built from the NestJS controllers and DTOs (`@nestjs/swagger`). A committed copy lives at `docs/openapi.json`. It is the single reviewed source for the web app and the Flutter mobile app.

## How the spec is produced

- Live: `GET /api/docs` (Swagger UI) and `/api/docs-json` on a running server.
- Offline, deterministic: `npm run openapi:export -- docs/openapi.json`. The script (`scripts/export-openapi.ts`) creates the Nest app without `init()` or `listen()`, so it opens no database, Redis or network connection, applies the same `api` global prefix as `main.ts`, builds the document with `src/openapi/openapi-config.ts` (shared with `main.ts`), sorts all keys and writes it with a trailing newline. It needs the normal env variables to exist, but throwaway values are fine (see the `openapi-contract` job in `.github/workflows/ci.yml`). Running it twice yields byte-identical output.
- CI (`openapi-contract` job in `ci.yml`, no secrets, no database) exports the spec and fails the PR when `docs/openapi.json` differs. If you change a controller or DTO, regenerate and commit `docs/openapi.json` in the same PR, so the contract change is reviewed as a diff.

## Quality of the contract

The spec is only as typed as the decorators. Endpoints whose responses lack `@ApiOkResponse({ type: ... })` appear with an empty response schema, and consumers get `unknown` for them. Improve this incrementally: add response DTO types to the endpoints a client actually calls (start with orders, availability, appointments, auth). Each improvement shows up in the `docs/openapi.json` diff.

## Web (pharmacy_front)

The frontend keeps a committed copy at `docs/openapi.json` and generated types at `src/types/api.generated.ts` (via `openapi-typescript`). To update after a backend contract change:

```bash
cp ../back-end/docs/openapi.json docs/openapi.json && npm run api:types
```

Use the generated `paths`/`components` types for request and response shapes in `src/lib`, so `tsc` fails when the contract changes under the code.

## Flutter mobile app (evuze_mobile, packages/evuze_api)

Not implemented here; recommended approach:

1. Copy `docs/openapi.json` into `packages/evuze_api/openapi/openapi.json` (same one-line copy as the web).
2. Generate the Dart client with openapi-generator, for example:
   `npx @openapitools/openapi-generator-cli generate -i openapi/openapi.json -g dart-dio -o packages/evuze_api --additional-properties=pubName=evuze_api,serializationLibrary=json_serializable` followed by `dart run build_runner build --delete-conflicting-outputs`.
   `dart-dio` is preferred over the plain `dart` generator because it fits interceptors (bearer token refresh) and typed models.
3. Do not edit generated files; put hand-written wrappers (auth refresh, error mapping) next to them.
4. Regenerate when `docs/openapi.json` changes; a CI step in the mobile repo can regenerate and fail on a diff, the same way the backend does.

Until the DTO coverage improves, expect some generated methods to return `dynamic`; fix them on the backend by adding response types, not by hand-editing the client.
