# Kartik Maas Tracker — Architecture

Standalone Node.js/Express web application for the 30-day Kartik Maas / Damodar Vows tracker (**26 October – 24 November 2026**, `Asia/Kolkata` calendar).

## High-level topology

- **Web service & static PWA (`server.js`, `site/`):**
  - Serves the frontend shell at `/kartik` (`/` redirects `302` to `/kartik`) and static assets from `site/` (`kartik.html`, `kartik.css`, `kartik.js`, `sw.js`, `kartik-manifest.json`, icons, and preview/darshan assets).
  - Security & HTTP middleware: `helmet` (CSP allowing Google Identity Services and Google Fonts), `compression`, `cookie-parser`, `morgan` (logs request paths without query strings), and `Cache-Control: no-store` on all `/api/*` responses.
- **Dual-database persistence (`identityConn` + `kartikConn`):**
  - User identity is shared with NexOS via `MONGO_URI`.
  - All Kartik application data and Web Push subscriptions are isolated in a dedicated MongoDB database via `KARTIK_MONGO_URI`.

## Database separation and ownership

| Connection | Env var | Typical DB | Models / Collections | Notes |
| --- | --- | --- | --- | --- |
| `identityConn` | `MONGO_URI` | `nexos` | `User` (`users`) | Shared identity only. `strict: true` schema; updates use `$set` only so NexOS-only fields (e.g. `sessionsValidAfter`) and existing `User._id` values are preserved. |
| `kartikConn` | `KARTIK_MONGO_URI` | `kartik_maas` | `KartikState` (`kartikstates`), `KartikAlert` (`kartikalerts`), `PushSubscription` (`pushsubscriptions`) | Dedicated Kartik data. Indexes include `KartikState` (`userId` unique, `data.vows.reminder.enabled`), `KartikAlert` (`userId` unique), and `PushSubscription` (`endpoint` unique, `userId`, `app`, `userId + updatedAt`). |

Cross-database model isolation is strictly enforced: `kartikConn` never registers `User`, and `identityConn` never registers `KartikState`, `KartikAlert`, or `PushSubscription`. All `PushSubscription` writes and deletions explicitly scope to `app: 'kartik'`.

## Connection management, readiness gating, and health

- **Deduplicated connections (`connectSingleDB`, `connectDB`):** Concurrent callers share the in-flight connection promise per database. Calling `connectDB()` while a connection is in `disconnecting` state (`readyState === 3`) fails fast instead of calling `openUri()`.
- **Route gating:** Middleware on `/api/auth`, `/api/me`, `/api/kartik`, and `/api/push` (excluding `DB_FREE_ROUTES`: `/api/push/config` and `/api/auth/logout`) awaits `connectDB()` and returns `503 { error: 'Database unavailable' }` unless **both** `identityConn` and `kartikConn` are connected (`connectionsReady()`).
- **Public config & health:**
  - `GET /api/config` returns `{ googleClientId }` without touching MongoDB.
  - `GET /api/health` checks both `identity` (`MONGO_URI`) and `kartik` (`KARTIK_MONGO_URI`) connections: returns HTTP `200` (`{ status: 'ok', service: 'kartik', ready: true, databases }`) when both are ready, or HTTP `503` (`status: 'degraded', ready: false`) otherwise.
  - `redactMongoSecrets` and `sanitizeDbError` ensure MongoDB URIs and credentials are never leaked in `/api/health` responses or error logs.

## Authentication & tracker sync

- **Google Sign-In (`POST /api/auth/google`):** Verifies the Google ID token via `google-auth-library`, upserts/updates `User` on `identityConn` using `$set` (handling duplicate-key races and preserving `nameCustom`), and issues a `35`-day JWT (`JWT_SECRET`) in an `HttpOnly`, `SameSite=Lax` cookie (`token`, marked `Secure` in production).
- **Auth middleware (`requireAuth`):** Verifies the `token` cookie and confirms the user still exists in `identityConn` (`User.exists({ _id })`), clearing the cookie and returning `401` if missing.
- **Optimistic concurrency & date locking (`PUT /api/kartik`):**
  - Requires matching integer `revision` (`428 REVISION_REQUIRED`, `409 REVISION_CONFLICT`).
  - Validates and sanitizes per-vow `reminder` objects (`400 INVALID_VOW_REMINDER`).
  - Enforces the 30-day journey window (**26 Oct – 24 Nov 2026**, `Asia/Kolkata` via `dayIndexIndia`): edits before Day 1 or for future days are rejected with `400 FUTURE_DAY_LOCKED`.
  - Updates `KartikAlert.tz` when a valid IANA time zone is supplied and at least one vow has an enabled individual reminder.

## Push reminders & scheduler lifecycle

- **VAPID & push subscriptions (`POST /api/push/subscribe`, `DELETE /api/push/subscribe`):** Accepts only `https:` endpoints on allowlisted browser push hosts (Google FCM, Mozilla, Windows WNS, Apple Push) and stores subscriptions in `kartikConn` with `app: 'kartik'`.
- **In-process scheduler (`initStartup`, `startAlertScheduler`):**
  - After the HTTP server starts listening, `initStartup()` waits for both DB connections before starting the 60-second `alertSchedulerTimer` (retrying every 30 seconds via `bootRetryTimer` while either DB is unavailable).
  - Every minute, `sweepAll()` runs inside the `26 Oct – 24 Nov 2026` India-calendar window:
    - `sweepAlerts`: delivers the global daily reminder within a 240-minute window in the user's `KartikAlert.tz`, skipping vows that have their own enabled reminder (`!hasOwnReminder`) and atomically claiming `lastSentFor` per local day.
    - `sweepVowReminders`: delivers per-vow reminders within a 60-minute catch-up window (`VOW_CATCHUP_MIN`), grouping vows due in the same minute and atomically claiming `vowSent.<vowId>`.
    - Gone subscriptions (`404` / `410`) are deleted (`app: 'kartik'`); transient delivery failures roll back the day's claim for retry.
- **Manual/external tick (`ALL /api/kartik/alerts/tick`):** Protected by constant-time `x-cron-key` header comparison against `KARTIK_CRON_KEY`.
- **Graceful shutdown (`shutdown`, `closeDBs`):** On `SIGTERM` / `SIGINT`, closes HTTP connections, stops scheduler/retry timers, and closes both Mongoose connections.

## API summary

| Endpoint | Auth / Guard | Purpose |
| --- | --- | --- |
| `GET /`, `GET /kartik` | Public | Redirect `/` → `/kartik`; serve PWA HTML |
| `GET /api/health` | Public | Dual-DB readiness status (`200` / `503`) |
| `GET /api/config` | Public | Returns `googleClientId` |
| `POST /api/auth/google` | Requires DBs | Google ID token login; sets `token` cookie |
| `POST /api/auth/logout` | Public | Clears `token` cookie |
| `GET /api/me`, `PUT /api/me` | `requireAuth` + DBs | Read/rename user profile (`nameCustom: true`) |
| `GET /api/kartik`, `PUT /api/kartik` | `requireAuth` + DBs | Load/save tracker state with `revision` locking |
| `GET /api/push/config` | Public | Returns VAPID enabled status & `publicKey` |
| `POST /api/push/subscribe`, `DELETE /api/push/subscribe` | `requireAuth` + DBs | Register/remove browser push subscription |
| `GET /api/kartik/alerts`, `PUT /api/kartik/alerts` | `requireAuth` + DBs | Read/update global reminder settings |
| `POST /api/kartik/alerts/test` | `requireAuth` + DBs | Send immediate test push notification |
| `ALL /api/kartik/alerts/tick` | `x-cron-key` + DBs | Trigger `sweepAll()` manually/externally |

## Automated tests

Run `npm test` (`node --test`):

- Unit, UI/DOM (`jsdom`), smoke, and mocked dual-DB tests run offline with no running MongoDB (`test/dual-db.test.js`, `test/mongo-test-safety.test.js`, `test/release-smoke.test.js`, `test/server-smoke.test.js`, `test/ui-tabs.test.js`, `test/vow-reminders.test.js`).
- Set `KARTIK_TEST_MONGO_URI=mongodb://127.0.0.1:27017` to also run the live MongoDB integration test in `test/vow-reminders.test.js`. `test/mongo-test-safety.js` enforces localhost-only `mongodb://` URIs, builds isolated `kartik_test_identity_*` and `kartik_test_data_*` database names (refusing reserved names like `nexos` and `kartik_maas`), and drops only those temporary databases on teardown.
