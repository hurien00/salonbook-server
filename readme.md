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


## Installation Instructions

1. Clone the server repository:
   ```bash
   git clone YOUR_SERVER_REPO_URL
   cd <server-project-folder>