# Damodar Vows — Kartik Maas Tracker

This repository is the **standalone Kartik application**: frontend, Express backend, Google sign-in, MongoDB persistence, and Web Push reminders. It does not depend on the NexOS backend.

- Main page: `/kartik`
- Health check: `/api/health` (returns `200` when both `MONGO_URI` and `KARTIK_MONGO_URI` are ready, or `503` if either is degraded)
- Server: `server.js`
- Architecture guide: [`ARCHITECTURE.md`](ARCHITECTURE.md)
- Environment template: [`.env.example`](.env.example)
- Vercel config: [`vercel.json`](vercel.json) + serverless entrypoint [`api/index.js`](api/index.js)
- Render blueprint (legacy fallback): [`render.yaml`](render.yaml)
- Frontend markup: `site/kartik.html`
- Stylesheet: `site/kartik.css`
- JavaScript: `site/kartik.js`
- Assets and service worker: `site/`
- WhatsApp/link-preview image: `site/kartik-share-26-oct-2026.png` (1200 × 630)
- Notification examples: `NOTIFICATION-PREVIEW.md`

Set the environment variables listed in [`.env.example`](.env.example) in Vercel Project Settings (migrating exact values from Render). Kartik uses a dual-database setup: `MONGO_URI` connects to the shared user identity database (`User` in `nexos.users`, preserving existing accounts and NexOS-only fields), while `KARTIK_MONGO_URI` connects to the dedicated Kartik Maas database (`KartikState`, `KartikAlert`, and `PushSubscription`). Follow [`SETUP-REMINDERS.md`](SETUP-REMINDERS.md) before deploying and see [`ARCHITECTURE.md`](ARCHITECTURE.md) for details.


**Calendar version:** 26 October–24 November 2026. On Vercel Serverless, configure an external trigger (e.g., cron-job.org) or `CRON_SECRET` Vercel cron hitting `/api/kartik/alerts/tick`; see `SETUP-REMINDERS.md`.

## Reliability and accessibility improvements

- Reminder time preferences are saved even when reminders are temporarily turned off.
- The reminder card explains the 26 Oct–24 Nov 2026 date window and device-controlled notification sound.
- Status updates are announced to assistive technology.
- Floating shloka animations respect the operating system's reduced-motion preference, and the timer runs less often to reduce unnecessary layout work on phones.
- Social-preview metadata includes image alternative text; CSS and JavaScript URLs are versioned to help browsers fetch the latest deployed files.
- Run `npm test` to perform offline smoke, UI, and dual-database isolation checks.

## 1.2.0
- Four tabs: Home, Daily, My Vows, Analysis (deep links `/kartik#home`, `#daily`, `#vows`, `#analysis`).
- Individual vow reminders next to the global reminder; see `SETUP-REMINDERS.md`.
- Testing mode, the Day 1 test banner and the clear-test button were removed. Run `npm test` (set `KARTIK_TEST_MONGO_URI` to include the MongoDB integration test).
