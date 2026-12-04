import { betterAuth } from 'better-auth';
import { APIError } from 'better-auth/api';
import { mongodbAdapter } from '@better-auth/mongo-adapter';
import { fromNodeHeaders } from 'better-auth/node';
import { jwt } from 'better-auth/plugins';
import { MongoClient, ObjectId } from 'mongodb';
import { getCollections } from '../db/collections.js';
import { getMongoUri } from '../db/uri.js';

let authPromise;
let authMongoClient;

const JWT_ISSUER = process.env.JWT_ISSUER || 'salonbook';
const JWT_AUDIENCE = process.env.JWT_AUDIENCE || 'salonbook-api';
const JWT_EXPIRATION = process.env.JWT_EXPIRATION || '15m';

async function createAuth() {
  const secret = process.env.BETTER_AUTH_SECRET;
  if (!secret) {
    throw new Error('BETTER_AUTH_SECRET is not configured on the server');
  }

  authMongoClient = new MongoClient(getMongoUri(), { maxPoolSize: 10 });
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
      minPasswordLength: 6,
      maxPasswordLength: 128,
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
      session: {
        create: {
          before: async (session, ctx) => {
            const user = await ctx?.context.internalAdapter.findUserById(session.userId);
            if (user?.isBlocked) {
              throw new APIError('FORBIDDEN', {
                message: 'Your account has been blocked. Please contact the salon administrator.',
                code: 'BLOCKED_USER',
              });
            }
          },
        },
      },
    },
    plugins: [
      
      jwt({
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

export async function attachSession(req, res, next) {
  try {
    if (req.user) {
      if (isBlockedUser(req.user)) {
        return res.status(403).json({ success: false, message: 'Account is blocked' });
      }
      return next();
    }
    const auth = await resolveAuth(req);

    if (auth.status !== 'authenticated') return next();

    if (isBlockedUser(auth.user)) {
      return res.status(403).json({ success: false, message: 'Account is blocked' });
    }

    req.user = auth.user;
    req.session = auth.session;
    return next();
  } catch (error) {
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
