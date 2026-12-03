import { betterAuth } from 'better-auth';
import { mongodbAdapter } from '@better-auth/mongo-adapter';
import { fromNodeHeaders } from 'better-auth/node';
import { MongoClient } from 'mongodb';

let authPromise;
let authMongoClient;

function buildAuthDbUri() {
  if (process.env.BETTER_AUTH_DB_URI) {
    return process.env.BETTER_AUTH_DB_URI;
  }

  const dbUser = process.env.DB_USER;
  const dbPassword = process.env.DB_PASSWORD;
  if (!dbUser || !dbPassword) {
    throw new Error('BETTER_AUTH_DB_URI or DB_USER/DB_PASSWORD must be configured');
  }

  return `mongodb+srv://${encodeURIComponent(dbUser)}:${encodeURIComponent(dbPassword)}@cluster0.93riodr.mongodb.net/?retryWrites=true&w=majority`;
}

async function createAuth() {
  const secret = process.env.BETTER_AUTH_SECRET;
  if (!secret) {
    throw new Error('BETTER_AUTH_SECRET is not configured on the server');
  }

  authMongoClient = new MongoClient(buildAuthDbUri());
  await authMongoClient.connect();
  const database = authMongoClient.db('salonbookdb');

  return betterAuth({
    secret,
    baseURL:
      process.env.BETTER_AUTH_URL ||
      process.env.CLIENT_URL ||
      'http://localhost:3000',
    user: {
      additionalFields: {
        role: {
          type: 'string',
          required: false,
          defaultValue: 'customer',
          input: true,
        },
        phone: {
          type: 'string',
          required: false,
          input: true,
        },
      },
    },
    emailAndPassword: {
      enabled: true,
    },
    database: mongodbAdapter(database, { client: authMongoClient }),
  });
}

/**
 * Lazily create a Better Auth instance that uses the same secret and database
 * as the client application. The session cookie is verified by Better Auth;
 * request headers are never trusted as identity.
 */
export function getAuth() {
  if (!authPromise) {
    authPromise = createAuth().catch((error) => {
      authPromise = undefined;
      if (authMongoClient) {
        authMongoClient.close().catch(() => {});
        authMongoClient = undefined;
      }
      throw error;
    });
  }
  return authPromise;
}

export async function getSession(req) {
  const auth = await getAuth();
  return auth.api.getSession({
    headers: fromNodeHeaders(req.headers),
  });
}

export async function getSessionUser(req) {
  const result = await getSession(req);
  if (!result?.user) return null;

  // Keep `_id` for the existing Mongo query helpers that expect it.
  return { ...result.user, _id: result.user.id };
}

export async function protect(req, res, next) {
  try {
    const result = await getSession(req);
    if (!result?.user) {
      return res.status(401).json({ success: false, message: 'Unauthorized' });
    }

    req.user = { ...result.user, _id: result.user.id };
    req.session = result.session;
    return next();
  } catch (error) {
    console.error('Session verification failed:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to verify authentication session',
    });
  }
}

export async function requireAdmin(req, res, next) {
  try {
    const result = await getSession(req);
    if (!result?.user) {
      return res.status(401).json({ success: false, message: 'Unauthorized' });
    }
    if (String(result.user.role || '').toLowerCase() !== 'admin') {
      return res.status(403).json({
        success: false,
        message: 'Forbidden: Only Admin can perform this action',
      });
    }

    req.user = { ...result.user, _id: result.user.id };
    req.session = result.session;
    return next();
  } catch (error) {
    console.error('Session verification failed:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to verify authentication session',
    });
  }
}
