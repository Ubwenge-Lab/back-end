# Medicine autocomplete (`GET /medications/suggest`)

Public (no login), throttled to 60 requests/min per IP, cacheable (`Cache-Control: public, max-age=60`).

## Request
`GET /medications/suggest?q=para`

- `q` is trimmed. Fewer than 2 chars (or more than 60) returns `{ "suggestions": [] }` (HTTP 200, not an error).
- `q` is plain text; `%`, `_`, quotes are literal.

## Response
```json
{ "suggestions": [
  { "text": "Paracetamol 500mg", "kind": "medicine", "medicationId": "uuid" },
  { "text": "Paracetamol", "kind": "registry" }
] }
```
- At most 8, deduplicated case-insensitively.
- `kind: "medicine"`: currently in stock at an approved pharmacy/active branch (matches name or chemical name); `medicationId` is present.
- `kind: "registry"`: a registered generic name that is NOT stocked nearby. Show it as "not stocked nearby" (e.g. greyed, no add-to-cart).
- Order: names starting with `q`, then names where a later word starts with `q`, then names containing `q`; stocked before registry within a tier.
- No prices, stock counts or pharmacy data. Matching is case-insensitive but not accent-insensitive.

## Client behaviour (web and mobile)
1. Debounce input 250 ms; do not call below 2 chars; cancel in-flight requests when the text changes.
2. Show the list under the field; support arrow keys + Enter (web) and tap (mobile).
3. On selection put `text` in the field and call the existing `GET /medications/search?query=<text>` (or `/medications/:id` when you want that exact item via `medicationId`).
4. On HTTP 429 just hide the suggestions; do not retry in a loop. Free typing + Enter must still search.
