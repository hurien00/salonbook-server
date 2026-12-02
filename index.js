import express from 'express';
import cors from 'cors';
import path from 'path';
import { fileURLToPath } from 'url';
import 'dotenv/config';
import { MongoClient, ObjectId } from 'mongodb';
import multer from 'multer';
import fs from 'fs';
import Stripe from 'stripe';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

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
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'x-user-role',
      'x-user-id',
      'x-user-email',
    ],
  }),
);

// Stripe webhooks must receive the raw request body so the signature can be verified.
// This route must be registered before express.json(), otherwise the body is parsed
// and Stripe's signature verification will fail.
// Accept both paths so local `stripe listen --forward-to .../api/webhooks/stripe`
// and dashboard webhooks configured at either URL are handled.
app.post(
  ['/webhooks/stripe', '/api/webhooks/stripe'],
  express.raw({ type: 'application/json', limit: '1mb' }),
  handleStripeWebhook,
);

app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

const uploadDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}
app.use('/uploads', express.static(uploadDir));

const storage = multer.diskStorage({
  destination(_req, _file, cb) {
    cb(null, uploadDir);
  },
  filename(_req, file, cb) {
    const ext = path.extname(file.originalname).toLowerCase();
    const base = path
      .basename(file.originalname, ext)
      .replace(/[^a-zA-Z0-9_-]/g, '_')
      .slice(0, 40);
    cb(null, `${Date.now()}-${base || 'service'}${ext}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter(_req, file, cb) {
    const allowedMimeTypes = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
    if (allowedMimeTypes.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error('Only JPG, PNG, WEBP, or GIF image files are allowed'));
    }
  },
});

function isValidHttpUrl(value) {
  if (!value || typeof value !== 'string') return false;
  try {
    const parsed = new URL(value.trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function removeLocalUploadIfExists(imageUrl) {
  if (!imageUrl || typeof imageUrl !== 'string') return;
  const marker = '/uploads/';
  const idx = imageUrl.indexOf(marker);
  if (idx === -1) return;

  const fileName = path.basename(imageUrl.slice(idx + marker.length));
  if (!fileName) return;

  const fullPath = path.join(uploadDir, fileName);
  if (fullPath.startsWith(uploadDir) && fs.existsSync(fullPath)) {
    fs.unlink(fullPath, (err) => {
      if (err) console.warn('Could not remove old upload:', err.message);
    });
  }
}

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

let usersCollection;
let servicesCollection;
let appointmentsCollection;
let transactionsCollection;

function buildCustomerQuery(currentUser) {
  const orConditions = [];
  if (currentUser?._id) {
    orConditions.push({ customerId: String(currentUser._id) });
    if (ObjectId.isValid(String(currentUser._id))) {
      orConditions.push({ customerId: new ObjectId(String(currentUser._id)) });
    }
  }
  if (currentUser?.id) {
    orConditions.push({ customerId: String(currentUser.id) });
  }
  if (currentUser?.email) {
    orConditions.push({ customerEmail: String(currentUser.email).toLowerCase() });
  }
  return orConditions.length > 0 ? { $or: orConditions } : { customerId: '__none__' };
}

function idVariants(values) {
  const variants = [];
  const seen = new Set();

  for (const value of values) {
    if (value === undefined || value === null || value === '') continue;
    const str = String(value);

    if (!seen.has(str)) {
      seen.add(str);
      variants.push(str);
    }
    if (ObjectId.isValid(str) && !seen.has(`oid:${str}`)) {
      seen.add(`oid:${str}`);
      variants.push(new ObjectId(str));
    }
  }

  return variants;
}

function normalizeStatus(value, fallback) {
  const status = String(value || fallback).trim().toLowerCase();
  return status || fallback;
}

async function enrichAppointments(appointments) {
  const items = Array.isArray(appointments) ? appointments.filter(Boolean) : [];
  if (items.length === 0) return [];

  const [services, customers] = await Promise.all([
    servicesCollection
      .find({ _id: { $in: idVariants(items.map((item) => item.serviceId)) } })
      .toArray(),
    usersCollection
      .find({ _id: { $in: idVariants(items.map((item) => item.customerId)) } })
      .toArray(),
  ]);

  const serviceMap = new Map(services.map((item) => [String(item._id), item]));
  const customerMap = new Map(customers.map((item) => [String(item._id), item]));

  return items.map((item) => {
    const service = serviceMap.get(String(item.serviceId));
    const customer = customerMap.get(String(item.customerId));

    return {
      ...item,
      status: normalizeStatus(item.status, 'pending'),
      paymentStatus: normalizeStatus(item.paymentStatus, 'unpaid'),
      serviceId: service || item.serviceId,
      customerId: customer || item.customerId,
      serviceName: item.serviceName || service?.serviceName || '',
      customerEmail: item.customerEmail || customer?.email || '',
    };
  });
}

async function enrichTransactions(transactions) {
  const items = Array.isArray(transactions) ? transactions.filter(Boolean) : [];
  if (items.length === 0) return [];

  const rawAppointments = await appointmentsCollection
    .find({ _id: { $in: idVariants(items.map((item) => item.appointmentId)) } })
    .toArray();
  const enrichedAppointments = await enrichAppointments(rawAppointments);
  const appointmentMap = new Map(
    enrichedAppointments.map((item) => [String(item._id), item]),
  );

  const customers = await usersCollection
    .find({ _id: { $in: idVariants(items.map((item) => item.customerId)) } })
    .toArray();
  const customerMap = new Map(customers.map((item) => [String(item._id), item]));

  return items.map((item) => ({
    ...item,
    status: normalizeStatus(item.status, 'paid'),
    customerId: customerMap.get(String(item.customerId)) || item.customerId,
    appointmentId: appointmentMap.get(String(item.appointmentId)) || item.appointmentId,
  }));
}

function getStripeClient() {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) {
    throw new Error('Stripe secret key is not configured on the server');
  }
  return new Stripe(key);
}

function buildReceipt(session, transaction) {
  const paymentIntent =
    typeof session?.payment_intent === 'object' ? session.payment_intent : null;
  const appointment =
    transaction?.appointmentId && typeof transaction.appointmentId === 'object'
      ? transaction.appointmentId
      : null;
  const service =
    appointment?.serviceId && typeof appointment.serviceId === 'object'
      ? appointment.serviceId
      : null;
  const customer =
    transaction?.customerId && typeof transaction.customerId === 'object'
      ? transaction.customerId
      : null;

  return {
    sessionId: session?.id || transaction?.stripeSessionId,
    transactionId: paymentIntent?.id || session?.id || transaction?.stripeSessionId,
    amount:
      session?.amount_total != null ? session.amount_total / 100 : Number(transaction?.amount || 0),
    currency: session?.currency || transaction?.currency || 'bdt',
    customerEmail: session?.customer_email || customer?.email || '',
    paymentDate: session?.created
      ? new Date(session.created * 1000).toISOString()
      : transaction?.createdAt,
    serviceName:
      session?.line_items?.data?.[0]?.description ||
      service?.serviceName ||
      appointment?.serviceName ||
      session?.metadata?.serviceName ||
      'Salon Service Appointment',
    appointmentDate: appointment?.appointmentDate || session?.metadata?.appointmentDate || '',
    timeSlot: appointment?.timeSlot || session?.metadata?.timeSlot || '',
    paymentStatus: appointment?.paymentStatus || 'paid',
  };
}

async function recordPaidCheckoutSession(session) {
  const appointmentId = session?.metadata?.appointmentId;
  if (!appointmentId || !ObjectId.isValid(String(appointmentId))) {
    throw new Error('Stripe session is missing a valid appointmentId metadata value');
  }

  const appointmentObjectId = new ObjectId(String(appointmentId));
  const appointment = await appointmentsCollection.findOne({ _id: appointmentObjectId });
  if (!appointment) {
    // Acknowledge the event so Stripe does not retry forever for a deleted appointment.
    console.warn(`Stripe webhook received for missing appointment ${appointmentId}`);
    return null;
  }

  const customerId = session?.metadata?.customerId || '';
  const customerIdValue = ObjectId.isValid(String(customerId))
    ? new ObjectId(String(customerId))
    : String(customerId);

  await appointmentsCollection.updateOne(
    { _id: appointmentObjectId },
    { $set: { paymentStatus: 'paid', updatedAt: new Date() } },
  );

  await transactionsCollection.updateOne(
    { stripeSessionId: String(session.id) },
    {
      $set: {
        appointmentId: appointmentObjectId,
        customerId: customerIdValue,
        amount: Number(session.amount_total || 0) / 100,
        currency: String(session.currency || 'bdt').toLowerCase(),
        stripeSessionId: String(session.id),
        status: 'paid',
        updatedAt: new Date(),
      },
      $setOnInsert: { createdAt: new Date() },
    },
    { upsert: true },
  );

  const transaction = await transactionsCollection.findOne({
    stripeSessionId: String(session.id),
  });
  const [data] = await enrichTransactions([transaction]);
  return data;
}

async function recordFailedCheckoutSession(session) {
  const appointmentId = session?.metadata?.appointmentId;
  if (!appointmentId || !ObjectId.isValid(String(appointmentId))) return null;

  const appointmentObjectId = new ObjectId(String(appointmentId));
  const appointment = await appointmentsCollection.findOne({ _id: appointmentObjectId });
  if (!appointment) return null;

  // Never downgrade a transaction that has already been marked paid.
  const existing = await transactionsCollection.findOne({
    stripeSessionId: String(session.id),
  });
  if (existing && normalizeStatus(existing.status, '') === 'paid') return null;

  const customerId = session?.metadata?.customerId || '';
  const customerIdValue = ObjectId.isValid(String(customerId))
    ? new ObjectId(String(customerId))
    : String(customerId);

  await transactionsCollection.updateOne(
    { stripeSessionId: String(session.id) },
    {
      $set: {
        appointmentId: appointmentObjectId,
        customerId: customerIdValue,
        amount: Number(session.amount_total || 0) / 100,
        currency: String(session.currency || 'bdt').toLowerCase(),
        stripeSessionId: String(session.id),
        status: 'failed',
        updatedAt: new Date(),
      },
      $setOnInsert: { createdAt: new Date() },
    },
    { upsert: true },
  );

  return null;
}

async function handleStripeWebhook(req, res) {
  const signature = req.headers['stripe-signature'];
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

  if (!webhookSecret) {
    console.error('Missing STRIPE_WEBHOOK_SECRET; cannot verify Stripe webhook');
    return res.status(500).json({
      received: false,
      message: 'Stripe webhook secret is not configured on the server',
    });
  }

  if (!signature) {
    return res.status(400).json({
      received: false,
      message: 'Missing stripe-signature header',
    });
  }

  let event;
  try {
    const stripe = getStripeClient();
    event = stripe.webhooks.constructEvent(req.body, signature, webhookSecret);
  } catch (error) {
    console.error('Stripe webhook signature verification failed:', error.message);
    return res.status(400).json({
      received: false,
      message: 'Invalid Stripe webhook signature',
    });
  }

  try {
    if (
      event.type === 'checkout.session.completed' ||
      event.type === 'checkout.session.async_payment_succeeded'
    ) {
      const session = event.data.object;
      if (session.payment_status === 'paid') {
        await recordPaidCheckoutSession(session);
      }
    } else if (
      event.type === 'checkout.session.async_payment_failed' ||
      event.type === 'checkout.session.expired'
    ) {
      await recordFailedCheckoutSession(event.data.object);
    }

    return res.json({ received: true });
  } catch (error) {
    console.error('Stripe webhook handling failed:', error);
    // Returning 500 tells Stripe to retry the event later.
    return res.status(500).json({
      received: false,
      message: 'Stripe webhook processing failed',
    });
  }
}

async function resolveRequestUser(req) {
  const userId = req.headers['x-user-id'] ? String(req.headers['x-user-id']).trim() : null;
  const userEmail = req.headers['x-user-email']
    ? String(req.headers['x-user-email']).trim().toLowerCase()
    : null;
  const headerRole = req.headers['x-user-role']
    ? String(req.headers['x-user-role']).trim().toLowerCase()
    : null;

  if (usersCollection && (userId || userEmail)) {
    const orConditions = [];
    if (userId) {
      orConditions.push({ _id: userId }, { id: userId });
      if (ObjectId.isValid(userId)) orConditions.push({ _id: new ObjectId(userId) });
    }
    if (userEmail) orConditions.push({ email: userEmail });

    if (orConditions.length > 0) {
      const dbUserDoc = await usersCollection.findOne({ $or: orConditions });
      if (dbUserDoc) {
        return { ...dbUserDoc, role: dbUserDoc.role || headerRole || 'customer' };
      }
    }
  }

  if (req.user) return req.user;
  if ((userId || userEmail) && headerRole) {
    return { _id: userId || userEmail, email: userEmail || '', role: headerRole };
  }

  return null;
}

async function requireAdmin(req, res, next) {
  try {
    const currentUser = await resolveRequestUser(req);
    if (currentUser && String(currentUser.role || '').toLowerCase() === 'admin') {
      req.user = currentUser;
      return next();
    }

    const headerRole = req.headers['x-user-role']
      ? String(req.headers['x-user-role']).toLowerCase()
      : null;
    if (headerRole === 'admin' && process.env.NODE_ENV !== 'production') {
      return next();
    }

    return res.status(403).json({
      success: false,
      message: 'Forbidden: Only Admin can perform this action',
    });
  } catch (error) {
    console.error('Admin verification error:', error);
    return res.status(500).json({ success: false, message: 'Failed to verify admin role' });
  }
}

async function startServer() {
  try {
    const connectedClient = await connectToMongoDB();
    const database = connectedClient.db('salonbookdb');
    usersCollection = database.collection('user');
    servicesCollection = database.collection('services');
    appointmentsCollection = database.collection('appointments');
    transactionsCollection = database.collection('transactions');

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

    app.get('/user', async (_req, res) => {
      try {
        const result = await usersCollection.find({}).toArray();
        res.json(result);
      } catch (error) {
        console.error('Error fetching users:', error);
        res.status(500).json({ success: false, message: 'Failed to fetch users' });
      }
    });

    // Admin: list & filter customers
    app.get('/users', requireAdmin, async (req, res) => {
      try {
        const { search, status } = req.query;
        const query = { role: { $ne: 'admin' } };

        if (status === 'active') {
          query.isBlocked = { $ne: true };
        } else if (status === 'blocked') {
          query.isBlocked = true;
        }

        if (search && String(search).trim()) {
          const regex = new RegExp(String(search).trim(), 'i');
          query.$or = [{ name: regex }, { email: regex }, { phone: regex }];
        }

        const data = await usersCollection.find(query).sort({ createdAt: -1 }).toArray();
        return res.json({ success: true, data });
      } catch (error) {
        console.error('Error fetching filtered users:', error);
        return res.status(500).json({ success: false, message: 'Failed to load customers' });
      }
    });

    // Admin: single customer + appointments
    app.get('/users/:id', requireAdmin, async (req, res) => {
      try {
        const { id } = req.params;
        const filter = { _id: { $in: idVariants([id]) } };
        const userDoc = await usersCollection.findOne(filter);
        if (!userDoc) {
          return res.status(404).json({ success: false, message: 'User not found' });
        }

        const customerApps = await appointmentsCollection
          .find(buildCustomerQuery(userDoc))
          .sort({ createdAt: -1 })
          .toArray();

        return res.json({
          success: true,
          data: { user: userDoc, appointments: customerApps },
        });
      } catch (error) {
        console.error('Error fetching user details:', error);
        return res.status(500).json({ success: false, message: 'Failed to load user details' });
      }
    });

    // Admin: block / unblock customer
    app.patch('/users/:id/block', requireAdmin, async (req, res) => {
      try {
        const { id } = req.params;
        const filter = { _id: { $in: idVariants([id]) } };
        const userDoc = await usersCollection.findOne(filter);
        if (!userDoc) {
          return res.status(404).json({ success: false, message: 'User not found' });
        }

        const nextBlocked = !Boolean(userDoc.isBlocked);
        await usersCollection.updateOne(filter, {
          $set: { isBlocked: nextBlocked, updatedAt: new Date() },
        });

        return res.json({
          success: true,
          message: `User ${nextBlocked ? 'blocked' : 'unblocked'} successfully`,
          data: { isBlocked: nextBlocked },
        });
      } catch (error) {
        console.error('Error toggling user block:', error);
        return res.status(500).json({ success: false, message: 'Failed to update user status' });
      }
    });

    // Update logged-in user/admin profile
    app.put('/auth/profile', async (req, res) => {
      try {
        const currentUser = await resolveRequestUser(req);
        if (!currentUser) {
          return res.status(401).json({ success: false, message: 'Unauthorized' });
        }

        const { name, phone, image } = req.body;
        if (!name || !String(name).trim()) {
          return res.status(400).json({ success: false, message: 'Name cannot be empty' });
        }

        const updateFields = {
          name: String(name).trim(),
          phone: phone !== undefined ? String(phone).trim() : currentUser.phone || '',
          updatedAt: new Date(),
        };

        if (image !== undefined && String(image).trim()) {
          if (!isValidHttpUrl(image)) {
            return res.status(400).json({ success: false, message: 'Invalid image URL' });
          }
          updateFields.image = String(image).trim();
        }

        const filter =
          currentUser._id && ObjectId.isValid(String(currentUser._id))
            ? { _id: new ObjectId(String(currentUser._id)) }
            : { email: String(currentUser.email).toLowerCase() };

        const updatedDoc = await usersCollection.findOneAndUpdate(
          filter,
          { $set: updateFields },
          { returnDocument: 'after' },
        );

        const resultDoc = updatedDoc?.value || updatedDoc || { ...currentUser, ...updateFields };
        return res.json({
          success: true,
          message: 'Profile updated successfully',
          data: resultDoc,
        });
      } catch (error) {
        console.error('Error updating profile:', error);
        return res.status(500).json({ success: false, message: 'Failed to update profile' });
      }
    });

    // Customer appointment stats
    app.get('/appointments/stats/customer', async (req, res) => {
      try {
        const currentUser = await resolveRequestUser(req);
        if (!currentUser) {
          return res.status(401).json({ success: false, message: 'Unauthorized' });
        }

        const items = await appointmentsCollection.find(buildCustomerQuery(currentUser)).toArray();
        let pending = 0;
        let confirmed = 0;
        let cancelled = 0;

        for (const item of items) {
          const st = String(item.status || 'Pending').toLowerCase();
          if (st === 'confirmed') confirmed += 1;
          else if (st === 'cancelled') cancelled += 1;
          else pending += 1;
        }

        return res.json({
          success: true,
          data: {
            total: items.length,
            pending,
            confirmed,
            cancelled,
          },
        });
      } catch (error) {
        console.error('Error fetching customer stats:', error);
        return res.status(500).json({ success: false, message: 'Failed to load customer stats' });
      }
    });

    // Admin overview KPI stats
    app.get('/appointments/stats/admin', async (_req, res) => {
      try {
        const [
          totalCustomers,
          totalActiveServices,
          totalAppointments,
          pendingAppointments,
          confirmedAppointments,
          successfulTransactions,
        ] = await Promise.all([
          usersCollection.countDocuments({ role: { $ne: 'admin' } }),
          servicesCollection.countDocuments({ status: 'active' }),
          appointmentsCollection.countDocuments({}),
          appointmentsCollection.countDocuments({ status: { $in: ['Pending', 'pending'] } }),
          appointmentsCollection.countDocuments({ status: { $in: ['Confirmed', 'confirmed'] } }),
          transactionsCollection.find({ status: { $in: ['paid', 'succeeded'] } }).toArray(),
        ]);

        const totalSuccessfulPayments = successfulTransactions.length;
        const totalRevenue = successfulTransactions.reduce(
          (sum, tx) => sum + Number(tx.amount || 0),
          0,
        );

        res.json({
          success: true,
          data: {
            totalCustomers,
            totalActiveServices,
            totalAppointments,
            pendingAppointments,
            confirmedAppointments,
            totalSuccessfulPayments,
            totalRevenue,
          },
        });
      } catch (error) {
        console.error('Error fetching admin stats:', error);
        res.status(500).json({ success: false, message: 'Failed to load admin stats' });
      }
    });

    // Get all services
    app.get('/services', async (req, res) => {
      try {
        const { search, category, sort, includeInactive } = req.query;
        const query = {};

        if (includeInactive !== 'true') query.status = 'active';
        if (category && category !== 'All') query.category = String(category);
        if (search && String(search).trim()) {
          query.serviceName = { $regex: String(search).trim(), $options: 'i' };
        }

        let sortOption = { createdAt: -1 };
        if (sort === 'price_asc') sortOption = { price: 1 };
        if (sort === 'price_desc') sortOption = { price: -1 };

        const data = await servicesCollection.find(query).sort(sortOption).toArray();
        res.json({ success: true, data });
      } catch (error) {
        console.error('Error fetching services:', error);
        res.status(500).json({ success: false, message: 'Failed to fetch services' });
      }
    });

    // Get single service by ID
    app.get('/services/:id', async (req, res) => {
      try {
        const { id } = req.params;
        if (!ObjectId.isValid(id)) {
          return res.status(400).json({ success: false, message: 'Invalid service ID' });
        }

        const service = await servicesCollection.findOne({ _id: new ObjectId(id) });
        if (!service) {
          return res.status(404).json({ success: false, message: 'Service not found' });
        }

        res.json({ success: true, data: service });
      } catch (error) {
        console.error('Error fetching service details:', error);
        res.status(500).json({ success: false, message: 'Failed to fetch service' });
      }
    });

    // Create service (Admin only)
    app.post('/services', requireAdmin, upload.single('image'), async (req, res) => {
      try {
        const { serviceName, category, description, price, duration, status, image } = req.body;
        const numericPrice = Number(price);
        const numericDuration = Number(duration);

        if (!serviceName || !String(serviceName).trim()) {
          return res.status(400).json({ success: false, message: 'Service Name is required' });
        }
        if (!category || !String(category).trim()) {
          return res.status(400).json({ success: false, message: 'Service Category is required' });
        }
        if (!description || !String(description).trim()) {
          return res.status(400).json({ success: false, message: 'Description is required' });
        }
        if (!Number.isFinite(numericPrice) || numericPrice <= 0) {
          return res.status(400).json({ success: false, message: 'Price must be a positive number' });
        }
        if (!Number.isFinite(numericDuration) || numericDuration <= 0) {
          return res.status(400).json({ success: false, message: 'Duration must be a positive number' });
        }

        let finalImageUrl = '';
        if (req.file) {
          finalImageUrl = `${req.protocol}://${req.get('host')}/uploads/${req.file.filename}`;
        } else if (isValidHttpUrl(image)) {
          finalImageUrl = String(image).trim();
        } else {
          return res.status(400).json({ success: false, message: 'Valid service image URL or file is required' });
        }

        const newService = {
          serviceName: String(serviceName).trim(),
          category: String(category).trim(),
          description: String(description).trim(),
          price: numericPrice,
          duration: numericDuration,
          image: finalImageUrl,
          status: status === 'inactive' ? 'inactive' : 'active',
          createdAt: new Date(),
          updatedAt: new Date(),
        };

        const insertResult = await servicesCollection.insertOne(newService);
        res.status(201).json({ success: true, data: { _id: insertResult.insertedId, ...newService } });
      } catch (error) {
        console.error('Error creating service:', error);
        res.status(500).json({ success: false, message: 'Failed to create service' });
      }
    });

    // Update service (Admin only)
    app.patch('/services/:id', requireAdmin, upload.single('image'), async (req, res) => {
      try {
        const { id } = req.params;
        if (!ObjectId.isValid(id)) {
          return res.status(400).json({ success: false, message: 'Invalid service ID' });
        }

        const existingService = await servicesCollection.findOne({ _id: new ObjectId(id) });
        if (!existingService) {
          return res.status(404).json({ success: false, message: 'Service not found' });
        }

        const { serviceName, category, description, price, duration, status, image } = req.body;
        const updateFields = { updatedAt: new Date() };

        if (serviceName !== undefined) {
          if (!String(serviceName).trim()) {
            return res.status(400).json({ success: false, message: 'Service Name cannot be empty' });
          }
          updateFields.serviceName = String(serviceName).trim();
        }
        if (category !== undefined) {
          if (!String(category).trim()) {
            return res.status(400).json({ success: false, message: 'Service Category cannot be empty' });
          }
          updateFields.category = String(category).trim();
        }
        if (description !== undefined) {
          if (!String(description).trim()) {
            return res.status(400).json({ success: false, message: 'Description cannot be empty' });
          }
          updateFields.description = String(description).trim();
        }
        if (price !== undefined) {
          const numericPrice = Number(price);
          if (!Number.isFinite(numericPrice) || numericPrice <= 0) {
            return res.status(400).json({ success: false, message: 'Price must be a positive number' });
          }
          updateFields.price = numericPrice;
        }
        if (duration !== undefined) {
          const numericDuration = Number(duration);
          if (!Number.isFinite(numericDuration) || numericDuration <= 0) {
            return res.status(400).json({ success: false, message: 'Duration must be a positive number' });
          }
          updateFields.duration = numericDuration;
        }
        if (status !== undefined) {
          updateFields.status = status === 'inactive' ? 'inactive' : 'active';
        }
        if (req.file) {
          updateFields.image = `${req.protocol}://${req.get('host')}/uploads/${req.file.filename}`;
          removeLocalUploadIfExists(existingService.image);
        } else if (image !== undefined) {
          if (!isValidHttpUrl(image)) {
            return res.status(400).json({ success: false, message: 'Invalid service image URL' });
          }
          updateFields.image = String(image).trim();
          removeLocalUploadIfExists(existingService.image);
        }

        const updatedDoc = await servicesCollection.findOneAndUpdate(
          { _id: new ObjectId(id) },
          { $set: updateFields },
          { returnDocument: 'after' },
        );

        res.json({ success: true, data: updatedDoc?.value || updatedDoc });
      } catch (error) {
        console.error('Error updating service:', error);
        res.status(500).json({ success: false, message: 'Failed to update service' });
      }
    });

    // Delete service (Admin only)
    app.delete('/services/:id', requireAdmin, async (req, res) => {
      try {
        const { id } = req.params;
        if (!ObjectId.isValid(id)) {
          return res.status(400).json({ success: false, message: 'Invalid service ID' });
        }

        const existingService = await servicesCollection.findOne({ _id: new ObjectId(id) });
        if (!existingService) {
          return res.status(404).json({ success: false, message: 'Service not found' });
        }

        await servicesCollection.deleteOne({ _id: new ObjectId(id) });
        removeLocalUploadIfExists(existingService.image);
        res.json({ success: true, message: 'Service deleted successfully' });
      } catch (error) {
        console.error('Error deleting service:', error);
        res.status(500).json({ success: false, message: 'Failed to delete service' });
      }
    });

    // Create appointment request (Authenticated Customers only)
    app.post('/appointments', async (req, res) => {
      try {
        const currentUser = await resolveRequestUser(req);
        if (!currentUser) {
          return res.status(401).json({
            success: false,
            message: 'Unauthorized: Please sign in as a customer to book an appointment',
          });
        }

        if (String(currentUser.role || 'customer').toLowerCase() === 'admin') {
          return res.status(403).json({
            success: false,
            message: 'Forbidden: Only customers can submit appointment requests',
          });
        }

        const { serviceId, appointmentDate, timeSlot, message } = req.body;
        if (!serviceId || !ObjectId.isValid(String(serviceId))) {
          return res.status(400).json({ success: false, message: 'Valid service ID is required' });
        }
        if (!appointmentDate || !String(appointmentDate).trim()) {
          return res.status(400).json({ success: false, message: 'Appointment date is required' });
        }
        if (!timeSlot || !String(timeSlot).trim()) {
          return res.status(400).json({ success: false, message: 'Available time slot is required' });
        }

        const serviceObjId = new ObjectId(String(serviceId));
        const service = await servicesCollection.findOne({ _id: serviceObjId });
        if (!service) {
          return res.status(404).json({ success: false, message: 'Service not found' });
        }

        if (String(service.status).toLowerCase() !== 'active') {
          return res.status(400).json({
            success: false,
            message: 'This service is currently inactive and cannot be booked',
          });
        }

        const cleanDate = String(appointmentDate).trim();
        const cleanSlot = String(timeSlot).trim();

        const duplicateActive = await appointmentsCollection.findOne({
          serviceId: { $in: [serviceObjId, String(service._id)] },
          appointmentDate: cleanDate,
          timeSlot: cleanSlot,
          status: { $in: ['Pending', 'Confirmed', 'pending', 'confirmed'] },
        });

        if (duplicateActive) {
          return res.status(409).json({
            success: false,
            message: 'This date and time slot is already booked for this service',
          });
        }

        const customerIdValue =
          currentUser._id && ObjectId.isValid(String(currentUser._id))
            ? new ObjectId(String(currentUser._id))
            : String(currentUser._id || currentUser.id || '');

        const newAppointment = {
          serviceId: serviceObjId,
          serviceName: service.serviceName,
          customerId: customerIdValue,
          customerEmail: String(currentUser.email || '').toLowerCase(),
          appointmentDate: cleanDate,
          timeSlot: cleanSlot,
          message: message ? String(message).trim() : '',
          servicePrice: Number(service.price || 0),
          paymentStatus: 'unpaid',
          status: 'pending',
          createdAt: new Date(),
          updatedAt: new Date(),
        };

        const insertResult = await appointmentsCollection.insertOne(newAppointment);
        return res.status(201).json({
          success: true,
          message: 'Appointment request submitted successfully!',
          data: { _id: insertResult.insertedId, ...newAppointment },
        });
      } catch (error) {
        console.error('Error creating appointment:', error);
        return res.status(500).json({ success: false, message: 'Failed to submit appointment request' });
      }
    });

    // Admin: all appointments with optional status/search filters
    app.get('/appointments/admin/all', requireAdmin, async (req, res) => {
      try {
        const { status, search } = req.query;
        const query = {};

        if (status && String(status).toLowerCase() !== 'all') {
          const normalized = String(status).toLowerCase();
          query.status = {
            $in: [normalized, normalized.charAt(0).toUpperCase() + normalized.slice(1)],
          };
        }

        const appointments = await appointmentsCollection
          .find(query)
          .sort({ createdAt: -1 })
          .toArray();
        let data = await enrichAppointments(appointments);

        const term = String(search || '').trim().toLowerCase();
        if (term) {
          data = data.filter((item) => {
            const customerName =
              item.customerId && typeof item.customerId === 'object'
                ? String(item.customerId.name || '')
                : '';
            const serviceName =
              item.serviceId && typeof item.serviceId === 'object'
                ? String(item.serviceId.serviceName || '')
                : String(item.serviceName || '');
            return (
              customerName.toLowerCase().includes(term) ||
              String(item.customerEmail || '').toLowerCase().includes(term) ||
              serviceName.toLowerCase().includes(term)
            );
          });
        }

        return res.json({ success: true, count: data.length, data });
      } catch (error) {
        console.error('Error fetching admin appointments:', error);
        return res
          .status(500)
          .json({ success: false, message: 'Failed to load appointments' });
      }
    });

    // Get appointments (Admin: all; Customer: own)
    app.get('/appointments', async (req, res) => {
      try {
        const currentUser = await resolveRequestUser(req);
        if (!currentUser) {
          return res.status(401).json({ success: false, message: 'Unauthorized' });
        }

        const role = String(currentUser.role || 'customer').toLowerCase();
        const query = role === 'admin' ? {} : buildCustomerQuery(currentUser);

        const appointments = await appointmentsCollection
          .find(query)
          .sort({ createdAt: -1 })
          .toArray();
        const data = await enrichAppointments(appointments);
        return res.json({ success: true, data });
      } catch (error) {
        console.error('Error fetching appointments:', error);
        return res.status(500).json({ success: false, message: 'Failed to fetch appointments' });
      }
    });

    // Admin: confirm a pending appointment
    app.patch('/appointments/:id/confirm', requireAdmin, async (req, res) => {
      try {
        const { id } = req.params;
        if (!ObjectId.isValid(id)) {
          return res.status(400).json({ success: false, message: 'Invalid appointment ID' });
        }

        const appointment = await appointmentsCollection.findOne({ _id: new ObjectId(id) });
        if (!appointment) {
          return res.status(404).json({ success: false, message: 'Appointment not found' });
        }
        if (normalizeStatus(appointment.status, 'pending') === 'cancelled') {
          return res.status(400).json({
            success: false,
            message: 'Cancelled appointments cannot be confirmed',
          });
        }

        const updated = await appointmentsCollection.findOneAndUpdate(
          { _id: new ObjectId(id) },
          { $set: { status: 'confirmed', updatedAt: new Date() } },
          { returnDocument: 'after' },
        );
        const [data] = await enrichAppointments([updated?.value || updated]);

        return res.json({
          success: true,
          message: 'Appointment confirmed successfully',
          data,
        });
      } catch (error) {
        console.error('Error confirming appointment:', error);
        return res.status(500).json({ success: false, message: 'Failed to confirm appointment' });
      }
    });

    // Admin: cancel an appointment
    app.patch('/appointments/:id/admin-cancel', requireAdmin, async (req, res) => {
      try {
        const { id } = req.params;
        if (!ObjectId.isValid(id)) {
          return res.status(400).json({ success: false, message: 'Invalid appointment ID' });
        }

        const appointment = await appointmentsCollection.findOne({ _id: new ObjectId(id) });
        if (!appointment) {
          return res.status(404).json({ success: false, message: 'Appointment not found' });
        }

        const updated = await appointmentsCollection.findOneAndUpdate(
          { _id: new ObjectId(id) },
          { $set: { status: 'cancelled', updatedAt: new Date() } },
          { returnDocument: 'after' },
        );
        const [data] = await enrichAppointments([updated?.value || updated]);

        return res.json({
          success: true,
          message: 'Appointment cancelled successfully',
          data,
        });
      } catch (error) {
        console.error('Error cancelling appointment:', error);
        return res.status(500).json({ success: false, message: 'Failed to cancel appointment' });
      }
    });

    // Update appointment status (Customer: cancel own Pending; Admin: Confirm or Cancel)
    app.patch('/appointments/:id/status', async (req, res) => {
      try {
        const { id } = req.params;
        if (!ObjectId.isValid(id)) {
          return res.status(400).json({ success: false, message: 'Invalid appointment ID' });
        }

        const currentUser = await resolveRequestUser(req);
        if (!currentUser) {
          return res.status(401).json({ success: false, message: 'Unauthorized' });
        }

        const appointment = await appointmentsCollection.findOne({ _id: new ObjectId(id) });
        if (!appointment) {
          return res.status(404).json({ success: false, message: 'Appointment not found' });
        }

        const rawStatus = String(req.body.status || '').trim().toLowerCase();
        const targetStatus =
          rawStatus === 'confirmed' ? 'confirmed' : rawStatus === 'cancelled' ? 'cancelled' : null;

        if (!targetStatus) {
          return res.status(400).json({ success: false, message: 'Status must be Confirmed or Cancelled' });
        }

        const role = String(currentUser.role || 'customer').toLowerCase();

        if (role === 'admin') {
          const updated = await appointmentsCollection.findOneAndUpdate(
            { _id: new ObjectId(id) },
            { $set: { status: targetStatus, updatedAt: new Date() } },
            { returnDocument: 'after' },
          );
          const [data] = await enrichAppointments([updated?.value || updated]);
          return res.json({
            success: true,
            message: `Appointment ${targetStatus} successfully`,
            data,
          });
        }

        const userIdStr = String(currentUser._id || currentUser.id || '');
        const userEmailStr = String(currentUser.email || '').toLowerCase();
        const isOwner =
          (userIdStr && String(appointment.customerId) === userIdStr) ||
          (userEmailStr && String(appointment.customerEmail || '').toLowerCase() === userEmailStr);

        if (!isOwner) {
          return res.status(403).json({
            success: false,
            message: 'Forbidden: You can only cancel your own appointments',
          });
        }
        if (targetStatus !== 'cancelled') {
          return res.status(403).json({
            success: false,
            message: 'Customers can only cancel appointment requests',
          });
        }
        if (String(appointment.status).toLowerCase() !== 'pending') {
          return res.status(400).json({
            success: false,
            message: 'Only pending appointment requests can be cancelled',
          });
        }

        const updated = await appointmentsCollection.findOneAndUpdate(
          { _id: new ObjectId(id) },
          { $set: { status: 'cancelled', updatedAt: new Date() } },
          { returnDocument: 'after' },
        );
        const [data] = await enrichAppointments([updated?.value || updated]);

        return res.json({
          success: true,
          message: 'Appointment cancelled successfully',
          data,
        });
      } catch (error) {
        console.error('Error updating appointment status:', error);
        return res.status(500).json({ success: false, message: 'Failed to update appointment status' });
      }
    });

    // Create a Stripe Checkout Session for a confirmed appointment
    app.post('/transactions/create-checkout-session', async (req, res) => {
      try {
        const currentUser = await resolveRequestUser(req);
        if (!currentUser) {
          return res.status(401).json({ success: false, message: 'Unauthorized' });
        }

        const { appointmentId } = req.body;
        if (!appointmentId || !ObjectId.isValid(String(appointmentId))) {
          return res.status(400).json({ success: false, message: 'Valid appointment ID is required' });
        }

        const appointment = await appointmentsCollection.findOne({
          _id: new ObjectId(String(appointmentId)),
        });
        if (!appointment) {
          return res.status(404).json({ success: false, message: 'Appointment not found' });
        }

        const userIdStr = String(currentUser._id || currentUser.id || '');
        const userEmailStr = String(currentUser.email || '').toLowerCase();
        const isOwner =
          (userIdStr && String(appointment.customerId) === userIdStr) ||
          (userEmailStr &&
            String(appointment.customerEmail || '').toLowerCase() === userEmailStr);

        if (!isOwner) {
          return res.status(403).json({
            success: false,
            message: 'Not authorized to pay for this appointment',
          });
        }

        if (normalizeStatus(appointment.status, 'pending') !== 'confirmed') {
          return res.status(400).json({
            success: false,
            message: 'Only confirmed appointments can be paid for',
          });
        }
        if (normalizeStatus(appointment.paymentStatus, 'unpaid') === 'paid') {
          return res.status(400).json({
            success: false,
            message: 'This appointment has already been paid for',
          });
        }

        const service = await servicesCollection.findOne({
          _id: { $in: idVariants([appointment.serviceId]) },
        });
        const serviceName =
          appointment.serviceName || service?.serviceName || 'Salon Service Appointment';
        const amount = Number(appointment.servicePrice || service?.price || 0);

        if (!Number.isFinite(amount) || amount <= 0) {
          return res.status(400).json({
            success: false,
            message: 'Appointment price is invalid',
          });
        }

        const clientUrl = (process.env.CLIENT_URL || 'http://localhost:3000').replace(/\/+$/, '');
        const stripe = getStripeClient();
        const serviceImage = service?.image;
        const validImages =
          serviceImage && /^https?:\/\//i.test(serviceImage) && serviceImage.length <= 2000
            ? [serviceImage]
            : [];

        const session = await stripe.checkout.sessions.create({
          mode: 'payment',
          customer_email: currentUser.email || undefined,
          line_items: [
            {
              price_data: {
                currency: 'bdt',
                product_data: {
                  name: serviceName,
                  description: `Appointment on ${appointment.appointmentDate} at ${appointment.timeSlot}`,
                  images: validImages,
                },
                unit_amount: Math.round(amount * 100),
              },
              quantity: 1,
            },
          ],
          metadata: {
            appointmentId: String(appointment._id),
            customerId: userIdStr,
            serviceName,
            appointmentDate: String(appointment.appointmentDate || ''),
            timeSlot: String(appointment.timeSlot || ''),
          },
          success_url: `${clientUrl}/payment/success?session_id={CHECKOUT_SESSION_ID}&appointment_id=${appointment._id}`,
          cancel_url: `${clientUrl}/payment/cancel?appointment_id=${appointment._id}`,
        });

        return res.json({ success: true, url: session.url, sessionId: session.id });
      } catch (error) {
        console.error('Error creating checkout session:', error);
        return res.status(500).json({
          success: false,
          message: error.message || 'Failed to create payment session',
        });
      }
    });

    // Read-only verification for the Stripe success page.
    // This route NEVER marks an appointment as paid or writes a transaction.
    // The verified Stripe webhook (/webhooks/stripe) is the only writer.
    app.post('/transactions/checkout-verify', async (req, res) => {
      try {
        const currentUser = await resolveRequestUser(req);
        if (!currentUser) {
          return res.status(401).json({ success: false, message: 'Unauthorized' });
        }

        const { sessionId } = req.body;
        if (!sessionId) {
          return res.status(400).json({ success: false, message: 'Session ID is required' });
        }

        const stripe = getStripeClient();
        const session = await stripe.checkout.sessions.retrieve(String(sessionId), {
          expand: ['line_items', 'payment_intent'],
        });

        const role = String(currentUser.role || 'customer').toLowerCase();
        const currentUserId = String(currentUser._id || currentUser.id || '');
        if (
          role !== 'admin' &&
          session.metadata?.customerId &&
          session.metadata.customerId !== currentUserId
        ) {
          return res.status(403).json({
            success: false,
            message: 'This payment session does not belong to your account',
          });
        }

        if (session.status !== 'complete' || session.payment_status !== 'paid') {
          return res.status(400).json({
            success: false,
            message: 'Payment has not been completed yet',
          });
        }

        const appointmentId = session.metadata?.appointmentId;
        if (!appointmentId || !ObjectId.isValid(String(appointmentId))) {
          return res.status(400).json({
            success: false,
            message: 'Missing or invalid appointment metadata on Stripe session',
          });
        }

        // Read-only lookup. The transaction is created/updated exclusively by the
        // signature-verified Stripe webhook.
        const transaction = await transactionsCollection.findOne({
          stripeSessionId: String(sessionId),
        });

        if (!transaction) {
          return res.json({
            success: true,
            pending: true,
            message:
              'Stripe has confirmed the payment. The booking will be marked paid after the verified webhook is processed.',
            receipt: buildReceipt(session, null),
          });
        }

        const [data] = await enrichTransactions([transaction]);

        return res.json({
          success: true,
          pending: normalizeStatus(transaction.status, '') !== 'paid',
          message: 'Payment verified',
          data,
          receipt: buildReceipt(session, data),
        });
      } catch (error) {
        console.error('Error verifying checkout session:', error);
        return res.status(500).json({
          success: false,
          message: error.message || 'Failed to verify payment',
        });
      }
    });

    // Admin: all transactions
    app.get('/transactions/admin/all', requireAdmin, async (_req, res) => {
      try {
        const transactions = await transactionsCollection
          .find({})
          .sort({ createdAt: -1 })
          .toArray();
        const data = await enrichTransactions(transactions);
        return res.json({ success: true, count: data.length, data });
      } catch (error) {
        console.error('Error fetching transactions:', error);
        return res.status(500).json({ success: false, message: 'Failed to load transactions' });
      }
    });

    // Customer: own transaction history
    app.get('/transactions/my', async (req, res) => {
      try {
        const currentUser = await resolveRequestUser(req);
        if (!currentUser) {
          return res.status(401).json({ success: false, message: 'Unauthorized' });
        }

        const transactions = await transactionsCollection
          .find({
            customerId: {
              $in: idVariants([currentUser._id, currentUser.id]),
            },
          })
          .sort({ createdAt: -1 })
          .toArray();
        const data = await enrichTransactions(transactions);
        return res.json({ success: true, count: data.length, data });
      } catch (error) {
        console.error('Error fetching customer transactions:', error);
        return res.status(500).json({ success: false, message: 'Failed to load transactions' });
      }
    });

    // Get a transaction by Stripe session ID
    app.get('/transactions/session/:sessionId', async (req, res) => {
      try {
        const currentUser = await resolveRequestUser(req);
        if (!currentUser) {
          return res.status(401).json({ success: false, message: 'Unauthorized' });
        }

        const transaction = await transactionsCollection.findOne({
          stripeSessionId: String(req.params.sessionId),
        });
        if (!transaction) {
          return res.status(404).json({ success: false, message: 'Transaction not found' });
        }

        const role = String(currentUser.role || 'customer').toLowerCase();
        const currentUserId = String(currentUser._id || currentUser.id || '');
        if (role !== 'admin' && String(transaction.customerId) !== currentUserId) {
          return res.status(403).json({
            success: false,
            message: 'Not authorized to view this transaction',
          });
        }

        const [data] = await enrichTransactions([transaction]);
        return res.json({ success: true, data, receipt: buildReceipt(null, data) });
      } catch (error) {
        console.error('Error fetching transaction:', error);
        return res.status(500).json({ success: false, message: 'Failed to load transaction' });
      }
    });

    // Global & Multer error handler
    app.use((err, _req, res, _next) => {
      if (err instanceof multer.MulterError) {
        return res.status(400).json({ success: false, message: err.message });
      }
      if (err) {
        return res.status(400).json({ success: false, message: err.message || 'Bad request error' });
      }
      return res.status(500).json({ success: false, message: 'Internal server error' });
    });

    app.listen(port, () => {
      console.log(`salon running on port ${port}`);
    });
  } catch (err) {
    console.error('Failed to start server:', err);
    process.exit(1);
  }
}

void startServer();