import { ObjectId } from 'mongodb';
import Stripe from 'stripe';
import { getCollections } from '../db/collections.js';
import { enrichTransactions, normalizeStatus } from './appointmentHelpers.js';

export function getStripeClient() {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) {
    throw new Error('Stripe secret key is not configured on the server');
  }
  return new Stripe(key);
}

export function buildReceipt(session, transaction) {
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

export async function recordPaidCheckoutSession(session) {
  const { appointmentsCollection, transactionsCollection } = getCollections();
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

export async function recordFailedCheckoutSession(session) {
  const { appointmentsCollection, transactionsCollection } = getCollections();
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

export async function handleStripeWebhook(req, res) {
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
