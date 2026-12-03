import { betterAuth } from 'better-auth';
import { mongodbAdapter } from '@better-auth/mongo-adapter';
import { fromNodeHeaders } from 'better-auth/node';
import { jwt } from 'better-auth/plugins';
import { MongoClient, ObjectId } from 'mongodb';
import { getCollections } from '../db/collections.js';

let authPromise;
let authMongoClient;

const JWT_ISSUER = process.env.JWT_ISSUER || 'salonbook';
const JWT_AUDIENCE = process.env.JWT_AUDIENCE || 'salonbook-api';
const JWT_EXPIRATION = process.env.JWT_EXPIRATION || '15m';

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
      process.env.NEXT_PUBLIC_BETTER_AUTH_URL ||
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
    plugins: [
      /**
       * Registers the JWKS adapter and the server-only `verifyJWT` endpoint
       * used below. Issuer/audience must match the Next.js auth server.
       */
      jwt({
        // The API only verifies tokens. Disabling the header hook avoids
        // signing a fresh JWT on every server-side getSession() call.
        disableSettingJwtHeader: true,
        jwt: {
          issuer: JWT_ISSUER,
          audience: JWT_AUDIENCE,
          expirationTime: JWT_EXPIRATION,
        },
      }),
    ],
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
  if (!user) return null;

  const id =
    user.id !== undefined && user.id !== null
      ? String(user.id)
      : user._id !== undefined && user._id !== null
        ? String(user._id)
        : undefined;

  // Keep `_id` for the existing Mongo query helpers that expect it. Raw Mongo
  // documents expose `_id`; Better Auth session users expose a string `id`.
  return { ...user, id, _id: user._id ?? id };
}

function isBlockedUser(user) {
  return Boolean(user?.isBlocked);
}

function getBearerToken(req) {
  const header = req.headers?.authorization;
  if (typeof header !== 'string') return null;

  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : null;
}

async function findUserById(id) {
  if (id === undefined || id === null || id === '') return null;

  const { usersCollection } = getCollections();
  if (!usersCollection) return null;

  const stringId = String(id);
  const filters = [{ _id: stringId }];

  if (ObjectId.isValid(stringId)) {
    filters.push({ _id: new ObjectId(stringId) });
  }

  for (const filter of filters) {
    const user = await usersCollection.findOne(filter);
    if (user) return buildSessionUser(user);
  }

  return null;
}

async function verifyBearerToken(token) {
  const auth = await getAuth();
  const result = await auth.api.verifyJWT({ body: { token } });
  const payload = result?.payload;

  if (!payload?.sub) return null;

  // Re-read the user so blocked/role changes take effect immediately instead
  // of trusting potentially stale claims inside the token.
  const user = await findUserById(payload.sub);
  if (!user) return null;

  return {
    user,
    session: {
      id: payload.sid ?? null,
      userId: String(payload.sub),
      token,
    },
  };
}

/**
 * Resolve the request identity from a Bearer JWT first, then fall back to the
 * Better Auth session cookie. The cookie fallback keeps same-domain clients
 * working if a token has just expired or its signing key was rotated.
 *
 * `invalid-token` means a Bearer token was supplied but neither it nor the
 * session cookie could be verified. Protected routes reject that state while
 * public routes can continue as anonymous.
 */
async function resolveAuth(req) {
  const bearerToken = getBearerToken(req);
  let bearerInvalid = false;

  if (bearerToken) {
    const verified = await verifyBearerToken(bearerToken);
    if (verified) return { status: 'authenticated', ...verified };
    bearerInvalid = true;
  }

  const result = await getSession(req);
  if (result?.user) {
    return {
      status: 'authenticated',
      user: buildSessionUser(result.user),
      session: result.session,
    };
  }

  return { status: bearerInvalid ? 'invalid-token' : 'anonymous' };
}

export async function getSessionUser(req) {
  if (req.user) return isBlockedUser(req.user) ? null : req.user;

  try {
    const auth = await resolveAuth(req);
    if (auth.status !== 'authenticated' || isBlockedUser(auth.user)) return null;

    req.user = auth.user;
    req.session = auth.session;
    return auth.user;
  } catch {
    return null;
  }
}

/**
 * Attach a verified identity to every request when a Bearer token or session
 * cookie is present. Blocked accounts are rejected before they can reach any
 * API route.
 */
export async function attachSession(req, res, next) {
  try {
    if (req.user) {
      if (isBlockedUser(req.user)) {
        return res.status(403).json({ success: false, message: 'Account is blocked' });
      }
      return next();
    }

    const auth = await resolveAuth(req);

    // A stale Bearer token must not break public endpoints. Protected routes
    // re-resolve and reject the request with a 401.
    if (auth.status !== 'authenticated') return next();

    if (isBlockedUser(auth.user)) {
      return res.status(403).json({ success: false, message: 'Account is blocked' });
    }

    req.user = auth.user;
    req.session = auth.session;
    return next();
  } catch (error) {
    // Do not break public routes when the auth service is temporarily unavailable.
    // Protected routes will retry verification and return an error.
    console.error('Auth verification failed:', error);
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

    const auth = await resolveAuth(req);

    if (auth.status === 'invalid-token') {
      return res.status(401).json({ success: false, message: 'Invalid or expired token' });
    }

    if (auth.status !== 'authenticated') {
      return res.status(401).json({ success: false, message: 'Unauthorized' });
    }

    if (isBlockedUser(auth.user)) {
      return res.status(403).json({ success: false, message: 'Account is blocked' });
    }

    req.user = auth.user;
    req.session = auth.session;
    return next();
  } catch (error) {
    console.error('Auth verification failed:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to verify authentication session',
    });
  }
}

export async function requireAdmin(req, res, next) {
  try {
    if (!req.user) {
      const auth = await resolveAuth(req);

      if (auth.status === 'invalid-token') {
        return res.status(401).json({ success: false, message: 'Invalid or expired token' });
      }

      if (auth.status !== 'authenticated') {
        return res.status(401).json({ success: false, message: 'Unauthorized' });
      }

      req.user = auth.user;
      req.session = auth.session;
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
    console.error('Auth verification failed:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to verify authentication session',
    });
  }
}
