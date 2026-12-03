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
          input: false,
        },
        phone: {
          type: 'string',
          required: false,
          input: true,
        },
        isBlocked: {
          type: 'boolean',
          required: false,
          defaultValue: false,
          input: false,
        },
      },
    },
    emailAndPassword: {
      enabled: true,
    },
    databaseHooks: {
      user: {
        create: {
          before: async (user) => ({
            data: {
              ...user,
              role: 'customer',
            },
          }),
        },
      },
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

function buildSessionUser(user) {
  // Keep `_id` for the existing Mongo query helpers that expect it.
  return { ...user, _id: user.id };
}

function isBlockedUser(user) {
  return Boolean(user?.isBlocked);
}

export async function getSessionUser(req) {
  if (req.user) return req.user;

  const result = await getSession(req);
  if (!result?.user || isBlockedUser(result.user)) return null;
  return buildSessionUser(result.user);
}

/**
 * Attach a verified session to every request when a session cookie is present.
 * Blocked accounts are rejected before they can reach any API route.
 */
export async function attachSession(req, res, next) {
  try {
    if (req.user) {
      if (isBlockedUser(req.user)) {
        return res.status(403).json({ success: false, message: 'Account is blocked' });
      }
      return next();
    }

    const result = await getSession(req);
    if (!result?.user) return next();

    if (isBlockedUser(result.user)) {
      return res.status(403).json({ success: false, message: 'Account is blocked' });
    }

    req.user = buildSessionUser(result.user);
    req.session = result.session;
    return next();
  } catch (error) {
    // Do not break public routes when the auth service is temporarily unavailable.
    // Protected routes will retry verification and return an error.
    return next();
  }
}

export async function protect(req, res, next) {
  try {
    if (req.user) {
      if (isBlockedUser(req.user)) {
        return res.status(403).json({ success: false, message: 'Account is blocked' });
      }
      return next();
    }

    const result = await getSession(req);
    if (!result?.user) {
      return res.status(401).json({ success: false, message: 'Unauthorized' });
    }
    if (isBlockedUser(result.user)) {
      return res.status(403).json({ success: false, message: 'Account is blocked' });
    }

    req.user = buildSessionUser(result.user);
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
    if (!req.user) {
      const result = await getSession(req);
      if (!result?.user) {
        return res.status(401).json({ success: false, message: 'Unauthorized' });
      }
      if (isBlockedUser(result.user)) {
        return res.status(403).json({ success: false, message: 'Account is blocked' });
      }
      req.user = buildSessionUser(result.user);
      req.session = result.session;
    }

    if (isBlockedUser(req.user)) {
      return res.status(403).json({ success: false, message: 'Account is blocked' });
    }
    if (String(req.user.role || '').toLowerCase() !== 'admin') {
      return res.status(403).json({
        success: false,
        message: 'Forbidden: Only Admin can perform this action',
      });
    }

    return next();
  } catch (error) {
    console.error('Session verification failed:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to verify authentication session',
    });
  }
}
