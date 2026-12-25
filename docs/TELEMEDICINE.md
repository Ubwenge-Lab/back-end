# Telemedicine video

Video goes through a small provider adapter (`src/appointments/video/video-provider.ts`), selected by an environment variable. Switching provider is a configuration change.

## Providers

| `VIDEO_PROVIDER` | Domain | Token | Window enforced |
|---|---|---|---|
| `jitsi-public` (default) | meet.jit.si | none (`jwt: null`) | no (room is returned as before) |
| `jaas` | 8x8.vc | RS256 JWT minted per request | yes |

`jaas` needs all three of `JAAS_APP_ID`, `JAAS_KEY_ID`, `JAAS_PRIVATE_KEY`. If any is missing the API falls back to `jitsi-public` and `GET /system-admin/setup-check` reports `videoProvider: { name: "jaas", configured: false }`.

## Environment variables

- `VIDEO_PROVIDER`: `jitsi-public` (default) or `jaas`.
- `JAAS_APP_ID`: the JaaS AppID (looks like `vpaas-magic-cookie-...`).
- `JAAS_KEY_ID`: the API key id (`<AppID>/<short id>`).
- `JAAS_PRIVATE_KEY`: the PEM private key. Environment only, never committed. A single line with literal `\n` for newlines is accepted.
- `TELEMEDICINE_OPEN_BEFORE_MIN` (default 15), `TELEMEDICINE_CLOSE_AFTER_MIN` (default 90): join window around the appointment time. The window is computed from the real start (the Kigali-time schedule), see `docs/TIMEZONE.md`; `opensAt`/`closesAt` are true UTC instants (`Z`).

## Owner-only steps (JaaS)

1. Create a free account at https://jaas.8x8.vc and open the developer console.
2. API keys: generate a key pair. Download the private key and keep it safe; the console shows the key id and your AppID.
3. In Render (staging, then production) set exactly three values: `JAAS_APP_ID`, `JAAS_KEY_ID`, `JAAS_PRIVATE_KEY`, plus `VIDEO_PROVIDER=jaas`.
4. Check `GET /system-admin/setup-check`: `videoProvider.configured` must be `true`.
5. Verify the current free-plan limits on the 8x8 pricing page before relying on it for a pilot.

Staging stays on `jitsi-public` until the owner does this.

## Join window on appointment list and detail

`GET /appointments` and `GET /appointments/:id` add `telemedicine: { opensAt, closesAt }` (ISO UTC) to every `ONLINE` appointment; other types do not get the field. It is computed by the same function as the room endpoint's `window` (`TELEMEDICINE_OPEN_BEFORE_MIN`, default 15, and `TELEMEDICINE_CLOSE_AFTER_MIN`, default 90, relative to the appointment date), so the app can show "Join" without calling the room endpoint first. It is informational: the window is only enforced by the room endpoint with `VIDEO_PROVIDER=jaas`.

## `GET /appointments/:id/telemedicine-room`

Access is unchanged: only the appointment's doctor, its patient, the admin of its hospital, or a super admin.

Response (additive; existing fields kept):

```
provider: "jitsi-public" | "jaas"
domain: "meet.jit.si" | "8x8.vc"
roomName: string            // jaas: "<appId>/<room>", ready for the IFrame API
jitsiUrl: string            // URL without token
jwt: string | null          // null for jitsi-public
role: "moderator" | "participant"   // doctor = moderator, everyone else participant
window: { opensAt, closesAt }       // ISO UTC
lobbyRequired: true
recordingAllowed: false
```

With `jaas`, outside the window or for cancelled/completed/no-show appointments there is no token:

- 403 `{ code: "TELEMEDICINE_NOT_OPEN", opensAt, closesAt }`
- 409 `{ code: "TELEMEDICINE_CLOSED", opensAt?, closesAt? }`

### Web client contract

- Load `https://<domain>/external_api.js`, create `new JitsiMeetExternalAPI(domain, { roomName, jwt, ... })`; omit `jwt` when null.
- Enforce the lobby in the client: when the moderator joins, call `toggleLobby(true)`; the doctor admits the patient. `lobbyRequired` is always true.
- Recording is disabled by the token features (recording, livestreaming, transcription, outbound call all false). Do not offer a record button.
- On `TELEMEDICINE_NOT_OPEN`, show a countdown to `opensAt` (`opensAt` is a true UTC instant: show it in Kigali time, or the device's time, which is the same moment) and re-request when it opens.
- Re-request the room (a new token) on every join; tokens last 15 minutes and are never stored.

## Security notes

- The private key only ever comes from the environment; tokens are never logged or stored.
- The audit log records `TELEMEDICINE_TOKEN_ISSUED` with ids only (actor, appointment, provider, role): no token, no room name.
- The JWT carries a hashed user id and the display name only (no email, no avatar).
- Room names are an HMAC of the appointment id (`ROOM_NAME_SECRET`, or derived from `JWT_SECRET`).
