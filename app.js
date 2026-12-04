import express from 'express';
import cors from 'cors';
import { MongoClient } from 'mongodb';
import { attachSession } from './middleware/authMiddleware.js';
import { errorHandler, notFound } from './middleware/errorMiddleware.js';
import { initCollections } from './db/collections.js';
import { getMongoUri } from './db/uri.js';
import { uploadDir } from './utils/upload.js';
import userRoutes from './routes/userRoutes.js';
import serviceRoutes from './routes/serviceRoutes.js';
import appointmentRoutes from './routes/appointmentRoutes.js';
import transactionRoutes from './routes/transactionRoutes.js';
import webhookRoutes from './routes/webhookRoutes.js';

const app = express();

function normalizeOrigin(value) {
  return typeof value === 'string' ? value.trim().replace(/\/+$/, '') : '';
}

// Accept a single CLIENT_URL or a comma-separated ALLOWED_ORIGINS list so the
// deployed API can serve the production site and any preview domains.
const configuredOrigins = [process.env.CLIENT_URL, process.env.ALLOWED_ORIGINS]
  .filter(Boolean)
  .flatMap((value) => value.split(','))
  .map(normalizeOrigin)
  .filter(Boolean);

const allowedOrigins = new Set([...configuredOrigins]);

function isDevLoopback(origin) {
  return (
    process.env.NODE_ENV !== 'production' &&
    /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)
  );
}

app.use(
  cors({
    origin(origin, callback) {
      const normalized = normalizeOrigin(origin);
      if (!origin || allowedOrigins.has(normalized) || isDevLoopback(normalized)) {
        callback(null, true);
      } else {
        callback(new Error(`Blocked by CORS policy: ${origin}`));
      }
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
  }),
);

// Liveness check runs before the database middleware so it always responds.
app.get('/', (_req, res) => {
  res.send('connected');
});

app.get('/api/health', (_req, res) => {
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    service: 'SalonBook Backend REST API',
  });
});

let clientPromise;
let databasePromise;

/**
 * Reuse one MongoDB client across warm serverless invocations. On Vercel the
 * module scope survives between requests, so the connection is created once
 * per instance instead of on every request.
 */
export async function connectToMongoDB() {
  if (!clientPromise) {
    clientPromise = (async () => {
      const client = new MongoClient(getMongoUri(), { maxPoolSize: 10 });
      await client.connect();
      console.log('You successfully connected to MongoDB!');
      return client;
    })().catch((error) => {
      clientPromise = undefined;
      throw error;
    });
  }
  return clientPromise;
}

export async function ensureDatabase() {
  if (!databasePromise) {
    databasePromise = (async () => {
      const client = await connectToMongoDB();
      const database = client.db('salonbookdb');
      initCollections(database);
      return database;
    })().catch((error) => {
      databasePromise = undefined;
      throw error;
    });
  }
  return databasePromise;
}

// Make sure the collections exist before any route (including the Stripe
// webhook) touches MongoDB. Express 5 forwards rejected promises to the error
// handler automatically.
app.use(async (_req, _res, next) => {
  try {
    await ensureDatabase();
    next();
  } catch (error) {
    next(error);
  }
});

// Stripe webhooks must receive the raw body for signature verification, so they
// are mounted before the JSON body parsers.
app.use(
  ['/webhooks/stripe', '/api/webhooks/stripe'],
  express.raw({ type: 'application/json', limit: '1mb' }),
  webhookRoutes,
);

app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// Legacy local uploads. On Vercel static files are served from the CDN, but
// keeping this middleware is harmless and helps local development.
app.use('/uploads', express.static(uploadDir));

// Verify Better Auth sessions on every API request and reject blocked accounts.
app.use((req, res, next) => {
  if (req.path === '/' || req.path === '/api/health') return next();
  return attachSession(req, res, next);
});

app.use(userRoutes);
app.use(serviceRoutes);
app.use(appointmentRoutes);
app.use(transactionRoutes);

app.use(notFound);
app.use(errorHandler);

export default app;
