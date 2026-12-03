import express from 'express';
import cors from 'cors';
import 'dotenv/config';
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

app.use(
  ['/webhooks/stripe', '/api/webhooks/stripe'],
  express.raw({ type: 'application/json', limit: '1mb' }),
  webhookRoutes,
);

app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

app.use('/uploads', express.static(uploadDir));

let client;
try {
  client = new MongoClient(getMongoUri());
} catch (error) {
  console.error(error.message);
  process.exit(1);
}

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
