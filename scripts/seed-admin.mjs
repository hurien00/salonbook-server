import 'dotenv/config';
import { MongoClient } from 'mongodb';
import { getMongoUri } from '../db/uri.js';
import { getAuth } from '../middleware/authMiddleware.js';

const ADMIN_NAME = process.env.ADMIN_NAME || 'SalonBook Admin';
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || 'admin@salonbook.com').trim().toLowerCase();
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'Admin@12345';
const DB_NAME = 'salonbookdb';

async function main() {
  const client = new MongoClient(getMongoUri());
  await client.connect();

  try {
    const db = client.db(DB_NAME);
    const users = db.collection('user');

    const existing = await users.findOne({ email: ADMIN_EMAIL });
    let created = false;

    if (!existing) {
      const auth = await getAuth();
      const result = await auth.api.signUpEmail({
        body: {
          name: ADMIN_NAME,
          email: ADMIN_EMAIL,
          password: ADMIN_PASSWORD,
        },
      });

      if (!result?.user?.id) {
        throw new Error('Better Auth did not return a user id for the seeded admin');
      }

      created = true;
      console.log(`Created auth user ${ADMIN_EMAIL}`);
    } else {
      console.log(`Auth user ${ADMIN_EMAIL} already exists; ensuring admin role`);
    }

    const promotion = await users.updateOne(
      { email: ADMIN_EMAIL },
      { $set: { role: 'admin', isBlocked: false, updatedAt: new Date() } },
    );

    if (promotion.matchedCount === 0) {
      throw new Error(`Could not find ${ADMIN_EMAIL} after signup`);
    }

    console.log(`Admin ready: ${ADMIN_EMAIL}`);
    if (created) {
      console.log(`Password: ${ADMIN_PASSWORD}`);
    } else {
      console.log('Existing password left unchanged.');
    }
    console.log('Sign in at /signin, then open /dashboard/admin');
  } finally {
    await client.close();
  }
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error('Failed to seed admin:', error?.message || error);
    process.exit(1);
  });
