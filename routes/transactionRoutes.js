import express from 'express';
import { ObjectId } from 'mongodb';
import {
  getSessionUser as resolveRequestUser,
  requireAdmin,
} from '../middleware/authMiddleware.js';
import { getCollections } from '../db/collections.js';
import {
  enrichTransactions,
  idVariants,
  normalizeStatus,
} from '../utils/appointmentHelpers.js';
import { buildReceipt, getStripeClient } from '../utils/stripe.js';

const router = express.Router();

// Create a Stripe Checkout Session for a confirmed appointment
router.post('/transactions/create-checkout-session', async (req, res) => {
  const { appointmentsCollection, servicesCollection } = getCollections();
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
      (userEmailStr && String(appointment.customerEmail || '').toLowerCase() === userEmailStr);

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
router.post('/transactions/checkout-verify', async (req, res) => {
  const { transactionsCollection } = getCollections();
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
router.get('/transactions/admin/all', requireAdmin, async (_req, res) => {
  const { transactionsCollection } = getCollections();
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
router.get('/transactions/my', async (req, res) => {
  const { transactionsCollection } = getCollections();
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
router.get('/transactions/session/:sessionId', async (req, res) => {
  const { transactionsCollection } = getCollections();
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

export default router;
