# SalonBook - Server API

REST API and Stripe webhook service for **SalonBook**, a role-based salon appointment booking platform. The API handles services, appointments, payments, users, and admin operations, and it verifies every protected request against Better Auth sessions or signed JWTs.

- Client repository: <https://github.com/hurien00/salonbook-client>
- Server repository: <https://github.com/hurien00/salonbook-server>
- Live client: <https://salonbook-client-ten-iota.vercel.app>
- Live API: <https://salonbook-server-sable-omega.vercel.app>
- Local client: <http://localhost:3000>
- Local API: <http://localhost:5000>

> Deployment note: the client and API URLs are environment-driven. Both projects are deployed on Vercel. Set `CLIENT_URL`, `BETTER_AUTH_URL`, and `ALLOWED_ORIGINS` to the client origin, and set the client's `API_PROXY_TARGET` to this API origin. The client proxies API calls through a same-origin `/server-api` rewrite so cookies and Bearer auth work across domains.

## Tech Stack

- **Runtime:** Node.js 20+ (ES modules)
- **Framework:** Express 5
- **Database:** MongoDB (official `mongodb` driver - no ODM)
- **Auth:** Better Auth with the JWT plugin
- **Payments:** Stripe Checkout and signed webhooks
- **Dev tooling:** nodemon

## Features

### Authentication and authorization

- Better Auth owns sign-up, sign-in, Google OAuth, sessions, and JWT issuance.
- Passwords must be at least 6 characters and include one uppercase and one lowercase letter (`minPasswordLength: 6` plus the shared client validation).
- The API verifies either an `Authorization: Bearer <jwt>` token or the Better Auth session cookie on every request.
- Users are re-read from MongoDB after token verification, so role changes and blocked accounts take effect immediately.
- `protect` requires a valid session; `requireAdmin` additionally requires `role: "admin"`.
- Blocked users (`isBlocked: true`) are rejected globally with `403`, and Better Auth refuses to create a session for them, so blocked accounts cannot sign in at all.

### Services

- Public listing of active services with search, category filter, and price sorting.
- Inactive services are only visible when an admin requests `includeInactive=true`.
- `GET /services/:id` requires authentication, returns `404` for inactive services to non-admins, and lets admins fetch inactive records.
- Admin create, update, and delete. Images are uploaded to ImgBB by the client and stored as URLs; the API validates that the value is a valid HTTP(S) URL.

### Appointments

- Customers request appointments for active services.
- The API validates the date (today or later, `YYYY-MM-DD`) and the predefined time slot.
- A date + time slot can only be booked once globally (across all services) while a `Pending` or `Confirmed` appointment exists.
- Customers can cancel their own pending appointments.
- Admins can confirm or cancel appointments and see all bookings.

### Payments

- Stripe Checkout sessions are created for confirmed, unpaid appointments.
- Transactions are written only from verified Stripe webhook events (`checkout.session.completed`, `checkout.session.async_payment_succeeded`, failed/expired events).
- Transactions store `amount`, `currency`, `status`, and the Stripe session id.

### Users and admin tools

- Admin-only listing of users, blocking/unblocking, and transaction reporting.
- Profile updates (name, phone, image URL) for the signed-in user.

## Authentication Model

Better Auth runs in the Next.js client at `/api/auth`. The Express API registers the same Better Auth configuration with the `jwt()` plugin and verifies tokens through `auth.api.verifyJWT`.

| Credential | Source | Use |
| --- | --- | --- |
| `Authorization: Bearer <jwt>` | Better Auth JWT plugin (`set-auth-jwt`) | Primary API auth, works across domains |
| Better Auth session cookie | Next.js auth server | Same-domain fallback |

The client caches the JWT in memory, sends it with every API request, and retries once after refreshing on `401`. There is no separate hand-written JWT signing layer; Better Auth is the JWT issuer and the API middleware is the verifier. Both sides must share `BETTER_AUTH_SECRET`, `JWT_ISSUER`, `JWT_AUDIENCE`, and `JWT_EXPIRATION`.

## Environment Variables

Copy `.env.example` to `.env` and fill in the values.

| Variable | Required | Description |
| --- | --- | --- |
| `PORT` | No | API port. Default `5000`. |
| `NODE_ENV` | No | `development` or `production`. |
| `CLIENT_URL` | Yes | Public client origin used for CORS. |
| `ALLOWED_ORIGINS` | No | Extra comma-separated origins (for example a Vercel preview domain). |
| `BETTER_AUTH_DB_URI` | Yes | MongoDB connection string shared with the client. Single source of the DB URI. |
| `BETTER_AUTH_URL` | Yes | Public Better Auth origin (the Next.js app). |
| `BETTER_AUTH_SECRET` | Yes | Shared Better Auth secret. Must match the client. |
| `JWT_ISSUER` | No | JWT `iss` claim. Default `salonbook`. |
| `JWT_AUDIENCE` | No | JWT `aud` claim. Default `salonbook-api`. |
| `JWT_EXPIRATION` | No | Access-token lifetime. Default `15m`. |
| `STRIPE_SECRET_KEY` | Yes | Stripe secret key. |
| `STRIPE_WEBHOOK_SECRET` | Yes | Stripe webhook signing secret. |
| `ADMIN_NAME` | No | Name used by the admin seed script. |
| `ADMIN_EMAIL` | No | Admin email. Default `admin@salonbook.com`. |
| `ADMIN_PASSWORD` | No | Admin password. Default `Admin@12345`. |

`DB_USER` and `DB_PASSWORD` are no longer used. The API connects with `BETTER_AUTH_DB_URI` only.

## Local Setup

1. Clone the repository and install dependencies:

   ```bash
   git clone https://github.com/hurien00/salonbook-server.git
   cd salonbook-server
   npm install
   ```

2. Create the environment file:

   ```bash
   cp .env.example .env
   ```

   Set `BETTER_AUTH_DB_URI`, `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `CLIENT_URL`, and the Stripe keys. Use the same database and auth secret as the client app.

3. Seed the evaluation admin:

   ```bash
   npm run seed:admin
   ```

   The script creates the Better Auth account if needed, promotes it to `admin`, and clears any block flag.

4. Start the API:

   ```bash
   npm run dev
   ```

   The API listens on `http://localhost:5000`. Health check: `GET /api/health`.

## Evaluation Admin Credentials

| Field | Value |
| --- | --- |
| Email | `admin@salonbook.com` |
| Password | `Admin@12345` |
| Role | `admin` |

Sign in through the client at `/signin`; admins are redirected to `/dashboard/admin`. `npm run seed:admin` is idempotent: it creates the account when missing and always ensures the `admin` role and unblocked state. It does not overwrite an existing password. To reset the password, remove the Better Auth user for `admin@salonbook.com` and run the seed again, or set a different `ADMIN_EMAIL`.

## API Reference

All responses are JSON. Protected routes accept a Bearer JWT or a session cookie.

### Health

| Method | Path | Access | Description |
| --- | --- | --- | --- |
| `GET` | `/api/health` | Public | Health check. |

### Users

| Method | Path | Access | Description |
| --- | --- | --- | --- |
| `GET` | `/user` | Admin | List users. |
| `GET` | `/users` | Admin | List users with filters. |
| `GET` | `/users/:id` | Admin | Get one user. |
| `PUT` | `/auth/profile` | Signed in | Update own name, phone, or image URL. |
| `PATCH` | `/users/:id/block` | Admin | Toggle block/unblock for a user. |

### Services

| Method | Path | Access | Description |
| --- | --- | --- | --- |
| `GET` | `/services` | Public | List active services. Supports `search`, `category`, `sort=price_asc|price_desc`. |
| `GET` | `/services/:id` | Signed in | Get a single active service. Inactive services are admin-only. |
| `POST` | `/services` | Admin | Create a service. Requires a valid `image` URL. |
| `PATCH` | `/services/:id` | Admin | Update a service. Optional `image` URL. |
| `DELETE` | `/services/:id` | Admin | Delete a service. |

### Appointments

| Method | Path | Access | Description |
| --- | --- | --- | --- |
| `POST` | `/appointments` | Signed in | Request an appointment. |
| `GET` | `/appointments` | Signed in | Admin gets all; customers get their own. |
| `GET` | `/appointments/stats/customer` | Signed in | Customer dashboard statistics. |
| `GET` | `/appointments/stats/admin` | Admin | Admin dashboard statistics. |
| `GET` | `/appointments/admin/all` | Admin | List all appointments. |
| `PATCH` | `/appointments/:id/confirm` | Admin | Confirm a pending appointment. |
| `PATCH` | `/appointments/:id/admin-cancel` | Admin | Cancel an appointment. |
| `PATCH` | `/appointments/:id/status` | Signed in | Customers cancel their own pending appointment; admins confirm/cancel. |

### Payments and transactions

| Method | Path | Access | Description |
| --- | --- | --- | --- |
| `POST` | `/transactions/create-checkout-session` | Signed in | Create a Stripe Checkout session for a confirmed appointment. |
| `POST` | `/transactions/checkout-verify` | Signed in | Verify a returned Checkout session. |
| `GET` | `/transactions/my` | Signed in | List own transactions. |
| `GET` | `/transactions/session/:sessionId` | Signed in | Get a transaction by Stripe session id. |
| `GET` | `/transactions/admin/all` | Admin | List all transactions with currency. |
| `POST` | `/webhooks/stripe` | Stripe signature | Stripe webhook endpoint. |

## Project Structure

```
.
|-- db/
|   |-- collections.js      # Shared MongoDB collection handles
|   `-- uri.js              # BETTER_AUTH_DB_URI loader
|-- middleware/
|   |-- authMiddleware.js   # Better Auth + JWT verification
|   `-- errorMiddleware.js  # 404 and global error handling
|-- routes/
|   |-- appointmentRoutes.js
|   |-- serviceRoutes.js
|   |-- transactionRoutes.js
|   |-- userRoutes.js
|   `-- webhookRoutes.js
|-- scripts/
|   `-- seed-admin.mjs      # Admin account seeding
|-- utils/
|   |-- appointmentHelpers.js
|   |-- appointmentSlots.js # Server-side date/slot validation
|   |-- stripe.js
|   `-- upload.js
|-- index.js                # App bootstrap
|-- render.yaml             # Render Blueprint (build, start, health check)
|-- Dockerfile              # Container image for Railway/Fly/Koyeb
`-- .env.example
```

## Deployment Notes

Both the client and this API are deployed on Vercel. The server exports the Express app from `app.js` (with `index.js` re-exporting it and only opening a port when not running on Vercel), so Vercel detects it automatically as a single Express function. `render.yaml` and the production `Dockerfile` remain available as alternatives for Render, Railway, Fly.io, or any container host.

### 1. Database (MongoDB Atlas)

1. Create a free Atlas cluster and a database user with read/write access.
2. Allow network access from the hosting provider (`0.0.0.0/0` is the simplest option for evaluation).
3. Copy the SRV connection string. Both the client and the API must use the **same** `BETTER_AUTH_DB_URI`; the database name is `salonbookdb`.

### 2. API host (Vercel)

1. Push this repository to GitHub, then in Vercel choose **Add New > Project** and import the repo. Vercel detects Express automatically; no build command or output directory is required.
2. Add the environment variables below for **Production**:

   | Variable | Value |
   | --- | --- |
   | `CLIENT_URL` | Deployed client origin, e.g. `https://salonbook-client-ten-iota.vercel.app` |
   | `BETTER_AUTH_URL` | Same deployed client origin |
   | `ALLOWED_ORIGINS` | Optional comma-separated extra origins (preview domains) |
   | `BETTER_AUTH_DB_URI` | Atlas connection string |
   | `BETTER_AUTH_SECRET` | Long random secret, identical to the client |
   | `STRIPE_SECRET_KEY` | Stripe secret key (`sk_live_...` or `sk_test_...`) |
   | `STRIPE_WEBHOOK_SECRET` | Signing secret from the Stripe webhook endpoint |
   | `JWT_ISSUER` | `salonbook` |
   | `JWT_AUDIENCE` | `salonbook-api` |
   | `JWT_EXPIRATION` | `15m` |
   | `ADMIN_PASSWORD` | Optional; only used when running the seed script |

3. Deploy. Confirm `https://<api-host>/api/health` returns `{"status":"ok"}`.
4. In **Project Settings > Deployment Protection**, disable Vercel Authentication (SSO) so the API is publicly reachable by the client.
5. The evaluation admin account already exists in the shared Atlas database. To re-seed it, run the script locally with the production `BETTER_AUTH_DB_URI` and `BETTER_AUTH_SECRET`:

   ```bash
   npm run seed:admin
   ```

### 3. Cross-service settings

- **Database and auth:** point the deployed client and API at the same `BETTER_AUTH_DB_URI` and share one `BETTER_AUTH_SECRET`. The JWT issuer and audience must match on both sides.
- **Cross-domain cookies:** the client rewrites `/server-api/*` to the deployed API through `next.config.ts`. Browser requests stay same-origin, so Better Auth cookies are not dropped by third-party cookie rules, while API calls still use Bearer JWTs.
- **CORS:** set `CLIENT_URL` to the deployed client origin (no trailing slash needed). Add preview domains through the comma-separated `ALLOWED_ORIGINS` variable. `NODE_ENV=production` disables the localhost development fallback.
- **Stripe webhooks:** register `https://<api-host>/webhooks/stripe` (or `/api/webhooks/stripe`) in the Stripe dashboard for `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`, and `checkout.session.expired`, then set `STRIPE_WEBHOOK_SECRET`.
- **Images:** service and profile images are uploaded to ImgBB by the client. The API only stores and validates URLs, so no persistent local disk is required.
- **Serverless connections:** `app.js` caches one MongoDB client and one database/collection initialization per warm Vercel instance. Cold starts connect once, then reuse the pool for subsequent requests.

## Scripts

| Script | Description |
| --- | --- |
| `npm run dev` | Start with nodemon. |
| `npm start` | Start with Node. |
| `npm run seed:admin` | Create or promote the admin account. |
| `npm test` | Placeholder test command. |

## Security Notes

- Admin-only routes use `requireAdmin`; public listing never exposes inactive services.
- `GET /user` is admin-only and `includeInactive` is rejected for non-admins.
- `GET /services/:id` requires a signed-in user and hides inactive services from non-admins.
- Blocked accounts are rejected before route handlers run and cannot create a Better Auth session.
- Appointment ownership is checked for customer reads and cancellations.
- Stripe webhook signatures are verified before any transaction is recorded.
- Local `uploads/` remains available only for legacy images created before ImgBB was adopted.
