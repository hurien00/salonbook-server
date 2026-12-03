# SalonBook — Server Side

Backend REST API and payment webhook service for **SalonBook**, a role-based salon appointment booking platform built with Node.js, Express.js, MongoDB, JWT/Better Auth integration, and Stripe



## Important Features

- **Role-Based Access & Security:** Server-side JWT/authentication verification and role checks on protected endpoints, preventing unauthorized role access, blocked user access, or cross-user modifications
- **Salon Services Management:** Endpoints for fetching active services (with search by name, category filtering, and price sorting) plus admin create, update, delete, and active/inactive status endpoints
- **Appointment Booking & Lifecycle:** Customer appointment creation (`pending` status, `unpaid` payment status, duplicate active slot prevention, and active-service checks), customer cancellation of own pending requests, and admin confirmation or cancellation
- **Stripe Checkout & Verified Webhooks:** Creates Stripe Checkout sessions for confirmed appointments and updates payment status to `paid` while recording transactions only after verified Stripe webhook events
- **User & Transaction Monitoring:** Admin endpoints to list users, block/unblock accounts, and view payment transactions without manual payment status overrides

## Technology Stack

- **Runtime & Framework:** Node.js, Express.js
- **Language:**  JavaScript
- **Database:** MongoDB (with Mongoose / MongoDB driver)
- **Authentication & Authorization:** Better Auth & JWT verification middleware
- **Payments:** Stripe Checkout & Webhooks
- **API Style:** REST API

## Authentication (Better Auth JWT + Bearer middleware)

Protected API routes accept either of these credentials:

- `Authorization: Bearer <jwt>` — a short-lived token issued by the Next.js Better Auth server at `GET /api/auth/token`.
- The Better Auth session cookie, used as a same-domain fallback.

The Express server registers Better Auth's `jwt()` plugin and verifies tokens with `auth.api.verifyJWT`. After verification the user is re-read from MongoDB, so role changes and blocked accounts take effect immediately instead of relying on stale token claims. `requireAdmin` and the existing route-level ownership checks still run after authentication.

The client calls `GET /api/auth/token` through `lib/auth-client.ts`, caches the token in memory, and sends it from `lib/api.tsx`. A `401` triggers one token refresh and retry.

### JWT environment variables

Both the client and server must use the same values:

| Variable | Default | Purpose |
| --- | --- | --- |
| `BETTER_AUTH_SECRET` | — | Shared Better Auth signing secret |
| `BETTER_AUTH_URL` | `http://localhost:3000` | Public auth server origin (Next.js app) |
| `JWT_ISSUER` | `salonbook` | JWT `iss` claim |
| `JWT_AUDIENCE` | `salonbook-api` | JWT `aud` claim |
| `JWT_EXPIRATION` | `15m` | Access-token lifetime |

`BETTER_AUTH_DB_URI` (or `DB_USER`/`DB_PASSWORD`) must point to the same `salonbookdb` database as the client so the API can read the `jwks` signing keys and user records.

## Installation Instructions

1. Clone the server repository:
   ```bash
   git clone YOUR_SERVER_REPO_URL
   cd <server-project-folder>