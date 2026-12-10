# Tele Support Bot

Telegram support bot that forwards user messages into a manager group and sends manager replies back to the user.

## Stack

- Node.js + TypeScript
- Fastify
- Supabase Postgres
- Telegram Bot API webhook
- Render web service + cron ping

## Required env

```env
BOT_TOKEN=
TELEGRAM_WEBHOOK_SECRET=
MANAGER_GROUP_ID=
SUPABASE_URL=
SUPABASE_SERVICE_ROLE_KEY=
PUBLIC_BASE_URL=
SETUP_SECRET=
ADMIN_SECRET=
PORT=10000
```

`BOT_TOKEN` and `MANAGER_GROUP_ID` can be changed later from the admin panel. The env values are still kept as bootstrap fallbacks so the Render service can start cleanly.

## Run locally

```bash
npm install
npm run dev
```

## Test

```bash
npm run build
npm test
```

## Database

Run [`supabase/schema.sql`](./supabase/schema.sql) in your Supabase SQL editor.

## VPS Deployment (Recommended)

Fastify serves both the backend API/webhook and the Admin Dashboard (`/` and `/admin`) on a single process, with graceful shutdown (`SIGINT`/`SIGTERM`), automatic `.env` loading, and in-process 24h topic cleanup.

1. Copy `.env.example` to `.env` and fill in your values (`PUBLIC_BASE_URL`, `BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`, `MANAGER_GROUP_ID`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `ADMIN_SECRET`).

### Option A: Docker Compose (Recommended)

```bash
docker compose up -d --build
```

### Option B: PM2 (Node.js 22+)

```bash
npm ci --include=dev
npm run build
pm2 start ecosystem.config.cjs
pm2 save
```

### HTTPS Reverse Proxy

Telegram requires an HTTPS webhook URL. Put Caddy (automatic SSL) or Nginx in front of `127.0.0.1:10000`:
- Caddy: [`deploy/Caddyfile`](./deploy/Caddyfile)
- Nginx: [`deploy/nginx.conf`](./deploy/nginx.conf) (pair with Certbot for SSL)

Then open `https://<your-domain>/`, sign in with `ADMIN_SECRET`, and click `Set webhook` (or call `POST /telegram/set-webhook`).

## Vercel + Supabase (All-in-One)

Deploy the entire repo (backend API, Telegram webhook, Vercel Cron, and Admin UI) directly to Vercel from the repository root (`/`):

- Framework preset: `Other` (uses root [`vercel.json`](./vercel.json))
- Build command: `npm run vercel-build`
- Output directory: `public`
- Environment variables on Vercel:
  - `BOT_TOKEN`: Telegram BotFather token
  - `TELEGRAM_WEBHOOK_SECRET`: random secret used by Telegram webhook
  - `MANAGER_GROUP_ID`: Telegram manager group id (usually starts with `-100`)
  - `SUPABASE_URL`: Supabase project URL
  - `SUPABASE_SERVICE_ROLE_KEY`: Supabase service role key (server-side only)
  - `ADMIN_SECRET`: password/secret for admin panel and admin APIs (minimum 12 chars)
  - `SETUP_SECRET` (optional): secret for `/telegram/set-webhook`
  - `CRON_SECRET` (optional): secret sent by Vercel Cron to `/api/cron/cleanup-topics`
  - `PUBLIC_BASE_URL` (optional): auto-detected from `VERCEL_PROJECT_PRODUCTION_URL` / `VERCEL_URL` / request host if omitted

After deploying:
- Open `https://<your-vercel-domain>/` for the Admin Dashboard (Backend URL automatically defaults to the same Vercel domain).
- Enter `ADMIN_SECRET` and click `Set webhook` (or call `POST /telegram/set-webhook`).

## Render

Deploy with [`render.yaml`](./render.yaml). After deploy, call:

Manual Render build/start commands:

```bash
npm ci --include=dev && npm run build
```

```bash
npm start
```

`POST /telegram/set-webhook`

to register the webhook on Telegram.

If `SETUP_SECRET` is set, call the endpoint with header `x-setup-secret: <value>`.

### Render env checklist

Web service:

- `BOT_TOKEN`: Telegram BotFather token. Can be a bootstrap value and later replaced in `/admin`.
- `TELEGRAM_WEBHOOK_SECRET`: random secret used by Telegram webhook.
- `MANAGER_GROUP_ID`: Telegram manager group id, usually starts with `-100`.
- `SUPABASE_URL`: Supabase project URL.
- `SUPABASE_SERVICE_ROLE_KEY`: Supabase service role key. Keep server-side only.
- `PUBLIC_BASE_URL`: Render web service URL, for example `https://tele-support-bot.onrender.com`.
- `SETUP_SECRET`: optional secret for `/telegram/set-webhook`.
- `ADMIN_SECRET`: password/secret for admin panel and admin APIs.
- `ADMIN_CORS_ORIGIN`: Vercel admin URL, for example `https://tele-support-admin.vercel.app`. Use comma-separated URLs if needed.
- `PORT`: `10000`.

Cron service:

- `PUBLIC_BASE_URL`: same Render web service URL.

## Admin panel

Open:

`GET /admin`

Use `ADMIN_SECRET` in the password field. Admin APIs require `x-admin-secret`.

Bot setup in admin:

- Fill `BOT_TOKEN`.
- Fill `MANAGER_GROUP_ID`.
- Click `Save bot settings`.
- Click `Test bot token`.
- Click `Test group message`.
- Call `/telegram/set-webhook` once after the public URL and token are ready.

## Vercel admin UI

The prettier admin dashboard lives in [`admin-ui`](./admin-ui).

Deploy on Vercel:

- Project root directory: `admin-ui`
- Framework preset: `Other`
- Build command: `node build.cjs`
- Output directory: `.`
- Environment variable:
  - `RENDER_BACKEND_URL`: `https://your-render-service.onrender.com`

After Vercel gives you a URL, add it to the Render web service env:

```env
ADMIN_CORS_ORIGIN=https://your-admin-dashboard.vercel.app
```

Then redeploy Render. Open the Vercel dashboard and fill:

- Admin secret: same value as `ADMIN_SECRET`

If `RENDER_BACKEND_URL` is set on Vercel, the login screen only asks for the admin secret.

If Vercel shows `Failed to fetch`:

- Open `https://your-render-service.onrender.com/health` directly and confirm it returns `{"ok":true}`.
- Confirm `ADMIN_CORS_ORIGIN` on Render exactly matches the Vercel origin, with no trailing slash.
- Redeploy Render after changing `ADMIN_CORS_ORIGIN`.
- For temporary debugging only, set `ADMIN_CORS_ORIGIN=*`, redeploy, verify the dashboard, then replace it with the exact Vercel URL.

## MVP behavior

- User messages in private chat create or reuse an open ticket
- Bot can operate in classic group mode or forum topic mode
- In forum mode, each new ticket creates a dedicated topic in the manager group
- Manager replies inside the topic, bot forwards the reply back to the user
- /close closes the ticket and topic, /delete deletes the topic and closes the ticket
- Media relay uses Telegram `copyMessage`
- `/ticket`, `/close`, `/reopen`, and `/delete` work in the manager group
- Inline buttons support close, reopen, reply template, copy user id, and jump to user
- Telegram update ids are stored in `processed_updates` to reduce duplicate processing
- Operational events are stored in `events`
