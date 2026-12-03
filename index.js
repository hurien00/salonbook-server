import express from 'express';
import cors from 'cors';
import 'dotenv/config';
import { MongoClient } from 'mongodb';
import { attachSession } from './middleware/authMiddleware.js';
import { errorHandler, notFound } from './middleware/errorMiddleware.js';
import { initCollections } from './db/collections.js';
import { uploadDir } from './utils/upload.js';
import userRoutes from './routes/userRoutes.js';
import serviceRoutes from './routes/serviceRoutes.js';
import appointmentRoutes from './routes/appointmentRoutes.js';
import transactionRoutes from './routes/transactionRoutes.js';
import webhookRoutes from './routes/webhookRoutes.js';

const app = express();
const port = process.env.PORT || 5000;

const allowedOrigins = [
  process.env.CLIENT_URL || 'http://localhost:3000',
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  'http://localhost:3004',
  'http://127.0.0.1:3004',
];

app.use(
  cors({
    origin(origin, callback) {
      if (!origin || allowedOrigins.includes(origin) || process.env.NODE_ENV !== 'production') {
        callback(null, true);
      } else {
        callback(new Error('Blocked by CORS policy'));
      }
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
  }),
);

// Stripe webhooks must receive the raw request body so the signature can be verified.
// This route must be registered before express.json(), otherwise the body is parsed
// and Stripe's signature verification will fail.
// Accept both paths so local `stripe listen --forward-to .../api/webhooks/stripe`
// and dashboard webhooks configured at either URL are handled.
app.use(
  ['/webhooks/stripe', '/api/webhooks/stripe'],
  express.raw({ type: 'application/json', limit: '1mb' }),
  webhookRoutes,
);

app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

app.use('/uploads', express.static(uploadDir));

const dbUser = process.env.DB_USER;
const dbPassword = process.env.DB_PASSWORD;

if (!dbUser || !dbPassword) {
  console.error('Missing DB_USER or DB_PASSWORD in environment variables');
  process.exit(1);
}

const uri = `mongodb+srv://${encodeURIComponent(dbUser)}:${encodeURIComponent(dbPassword)}@cluster0.93riodr.mongodb.net/?retryWrites=true&w=majority`;
const client = new MongoClient(uri);

export async function connectToMongoDB() {
  await client.connect();
  console.log('You successfully connected to MongoDB!');
  return client;
}

async function startServer() {
  try {
    const connectedClient = await connectToMongoDB();
    initCollections(connectedClient.db('salonbookdb'));

    // Verify Better Auth sessions on every API request and reject blocked accounts.
    app.use((req, res, next) => {
      if (req.path === '/' || req.path === '/api/health') return next();
      return attachSession(req, res, next);
    });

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

    app.use(userRoutes);
    app.use(serviceRoutes);
    app.use(appointmentRoutes);
    app.use(transactionRoutes);

    // 404 fallback, then the global error handler.
    app.use(notFound);
    app.use(errorHandler);

    app.listen(port, () => {
      console.log(`salon running on port ${port}`);
    });
  } catch (err) {
    console.error('Failed to start server:', err);
    process.exit(1);
  }
}

void startServer();
