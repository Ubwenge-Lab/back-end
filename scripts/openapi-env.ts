// Imported first by export-openapi.ts: the optional game-day routes are only registered when this
// is set, so the export (and the committed docs/openapi.json) always documents them.
// Exporting never starts the server, so nothing is exposed by this.
process.env.GAME_DAY_ENABLED = 'true';
if (process.env.APP_ENV === 'production' || process.env.NODE_ENV === 'production') {
  process.env.APP_ENV = 'test';
}
