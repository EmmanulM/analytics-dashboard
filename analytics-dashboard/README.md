# QavaEat Analytics Dashboard

A tiny read-only dashboard for the `public.users` table. It has two parts:

- **`server.js`** — a small Node/Express backend. It connects to Postgres using the
  `analytics_readonly` role and exposes a few JSON endpoints.
- **`public/index.html`** — a plain HTML/JS page that calls those endpoints and
  renders the numbers. The backend also serves this file, so you only need to run
  one process.

Browsers can't speak the Postgres wire protocol directly, so the backend is required —
there's no way to skip straight to HTML/JS talking to Postgres.

## Setup

1. Copy `.env.example` to `.env` and confirm the `DATABASE_URL` matches the
   `analytics_readonly` connection string you created earlier:

   ```
   cp .env.example .env
   ```

2. Install dependencies:

   ```
   npm install
   ```

3. Start the server:

   ```
   npm start
   ```

4. Open your browser to:

   ```
   http://localhost:3001
   ```

## Testing the DB connection

Before checking the dashboard itself, hit the health check endpoint directly —
this is the fastest way to confirm the DB connection works at all:

```
curl http://localhost:3001/api/health
```

Expected response:

```json
{ "ok": true, "current_user": "analytics_readonly", "now": "2026-07-03T..." }
```

- If you get `{"ok": false, ...}` or a connection error, double check `DATABASE_URL`
  in `.env` — especially the password and the host (`kodama.proxy.rlwy.net`) and port.
- If the server won't even start ("Missing DATABASE_URL"), you skipped step 1.

Once `/api/health` works, refresh `http://localhost:3001` and the dashboard should
populate: total users, active/verified counts, a 30-day signup chart, role
breakdown, and sign-in method breakdown.

## Notes

- The `users` table has no last-login timestamp, so a "logins" panel isn't possible
  from this table alone — the dashboard says so rather than showing fake data.
- All queries filter out `deletedAt IS NOT NULL` rows so soft-deleted users don't
  skew the counts (except the summary card that explicitly counts deleted users).
- This connects with a read-only DB role, so there's no risk of the dashboard
  accidentally writing to production data.
