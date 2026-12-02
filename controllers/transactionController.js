const Stripe = require('stripe');
const Appointment = require('../models/Appointment');
const Transaction = require('../models/Transaction');

const getStripeClient = () => {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key || key === 'sk_test_your_stripe_secret_key_here') {
    throw new Error('Stripe secret key is not configured on the server');
  }
  return new Stripe(key);
};

// Build consistent receipt payload from a Stripe Checkout Session & DB transaction
const buildReceipt = (session, transaction) => {
  const paymentIntent =
    typeof session?.payment_intent === 'object' ? session.payment_intent : null;

  return {
    sessionId: session?.id || transaction?.stripeSessionId,
    transactionId: paymentIntent?.id || session?.id || transaction?.stripeSessionId,
    amount: session?.amount_total != null ? session.amount_total / 100 : transaction?.amount || 0,
    currency: session?.currency || transaction?.currency || 'usd',
    customerEmail: session?.customer_email || transaction?.customerId?.email || '',
    paymentDate: session?.created
      ? new Date(session.created * 1000).toISOString()
      : transaction?.createdAt,
    serviceName:
      session?.line_items?.data?.[0]?.description ||
      transaction?.appointmentId?.serviceId?.serviceName ||
      session?.metadata?.serviceName ||
      'Salon Service Appointment',
    appointmentDate: transaction?.appointmentId?.appointmentDate || session?.metadata?.appointmentDate || '',
    timeSlot: transaction?.appointmentId?.timeSlot || session?.metadata?.timeSlot || '',
    paymentStatus: transaction?.appointmentId?.paymentStatus || 'paid',
  };
};

// @desc    Create Stripe Checkout Session for a confirmed appointment
// @route   POST /api/transactions/create-checkout-session
// @access  Private/Customer
const createCheckoutSession = async (req, res, next) => {
  try {
    const { appointmentId } = req.body;

    if (!appointmentId) {
      return res.status(400).json({
        success: false,
        message: 'Appointment ID is required',
      });
    }

    const appointment = await Appointment.findById(appointmentId).populate('serviceId');
    if (!appointment) {
      return res.status(404).json({
        success: false,
        message: 'Appointment not found',
      });
    }

    // Security check: Must belong to requesting customer
    if (appointment.customerId.toString() !== req.user._id.toString()) {
      return res.status(403).json({
        success: false,
        message: 'Not authorized to pay for this appointment',
      });
    }

    // Rule: "Customers cannot pay for cancelled or pending appointments."
    if (appointment.status !== 'confirmed') {
      return res.status(400).json({
        success: false,
        message: `Cannot pay for this appointment. Status must be "confirmed", but current status is "${appointment.status}".`,
      });
    }

    if (appointment.paymentStatus === 'paid') {
      return res.status(400).json({
        success: false,
        message: 'This appointment has already been paid for.',
      });
    }

    const stripe = getStripeClient();
    const clientUrl = process.env.CLIENT_URL || 'http://localhost:3000';
    const serviceName = appointment.serviceId?.serviceName || 'Salon Service Appointment';
    const serviceImage = appointment.serviceId?.image;
    const validImages =
      serviceImage && /^https?:\/\//i.test(serviceImage) && serviceImage.length <= 2000
        ? [serviceImage]
        : [];

    // Create Stripe Checkout Session
    const session = await stripe.checkout.sessions.create({
      payment_method_types: ['card'],
      mode: 'payment',
      customer_email: req.user.email,
      line_items: [
        {
          price_data: {
            currency: 'usd',
            product_data: {
              name: serviceName,
              description: `Appointment on ${appointment.appointmentDate} at ${appointment.timeSlot}`,
              images: validImages,
            },
            unit_amount: Math.round(appointment.servicePrice * 100),
          },
          quantity: 1,
        },
      ],
      metadata: {
        appointmentId: appointment._id.toString(),
        customerId: req.user._id.toString(),
        serviceName,
        appointmentDate: appointment.appointmentDate,
        timeSlot: appointment.timeSlot,
      },
      success_url: `${clientUrl}/payment/success?session_id={CHECKOUT_SESSION_ID}&appointment_id=${appointment._id}`,
      cancel_url: `${clientUrl}/payment/cancel?appointment_id=${appointment._id}`,
    });

    res.json({
      success: true,
      url: session.url,
      sessionId: session.id,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Verify a completed Stripe Checkout Session (Reference: hireloop checkout-verify)
// @route   POST /api/transactions/checkout-verify
// @access  Private/Customer
const checkoutVerify = async (req, res, next) => {
  try {
    const { sessionId } = req.body;

    if (!sessionId) {
      return res.status(400).json({
        success: false,
        message: 'Session ID is required',
      });
    }

    const stripe = getStripeClient();
    const session = await stripe.checkout.sessions.retrieve(sessionId, {
      expand: ['line_items', 'payment_intent'],
    });

    // Security check: Verify session belongs to currently logged-in customer
    if (
      session.metadata?.customerId &&
      session.metadata.customerId !== req.user._id.toString() &&
      req.user.role !== 'admin'
    ) {
      return res.status(403).json({
        success: false,
        message: 'Forbidden: This payment session does not belong to your account',
      });
    }

    if (session.status !== 'complete' || session.payment_status !== 'paid') {
      return res.status(400).json({
        success: false,
        message: 'Payment has not been completed yet',
      });
    }

    const appointmentId = session.metadata?.appointmentId;
    const customerId = session.metadata?.customerId || req.user._id.toString();

    // Check if already recorded (idempotent check, e.g. from webhook)
    let transaction = await Transaction.findOne({ stripeSessionId: sessionId })
      .populate('customerId', 'name email')
      .populate({
        path: 'appointmentId',
        populate: { path: 'serviceId', select: 'serviceName category price duration image' },
      });

    if (transaction && transaction.status === 'paid') {
      return res.json({
        success: true,
        alreadyVerified: true,
        message: 'Payment already verified',
        data: transaction,
        receipt: buildReceipt(session, transaction),
      });
    }

    if (!appointmentId) {
      return res.status(400).json({
        success: false,
        message: 'Missing appointment metadata on Stripe session',
      });
    }

    // Fallback sync if webhook has not yet arrived after Stripe confirmed payment
    await Appointment.findByIdAndUpdate(appointmentId, {
      paymentStatus: 'paid',
    });

    transaction = await Transaction.findOneAndUpdate(
      { stripeSessionId: sessionId },
      {
        appointmentId,
        customerId,
        amount: (session.amount_total || 0) / 100,
        currency: session.currency || 'usd',
        stripeSessionId: sessionId,
        status: 'paid',
      },
      { upsert: true, new: true }
    )
      .populate('customerId', 'name email')
      .populate({
        path: 'appointmentId',
        populate: { path: 'serviceId', select: 'serviceName category price duration image' },
      });

    return res.json({
      success: true,
      alreadyVerified: false,
      message: 'Payment verified and recorded successfully',
      data: transaction,
      receipt: buildReceipt(session, transaction),
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Get all transactions (Admin)
// @route   GET /api/transactions/admin/all
// @access  Private/Admin
const getAllTransactionsAdmin = async (req, res, next) => {
  try {
    const transactions = await Transaction.find()
      .populate('customerId', 'name email phone')
      .populate({
        path: 'appointmentId',
        select: 'appointmentDate timeSlot servicePrice status paymentStatus',
        populate: {
          path: 'serviceId',
          select: 'serviceName category price',
        },
      })
      .sort({ createdAt: -1 });

    res.json({
      success: true,
      count: transactions.length,
      data: transactions,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Get customer's own transaction history
// @route   GET /api/transactions/my
// @access  Private/Customer
const getMyTransactions = async (req, res, next) => {
  try {
    const transactions = await Transaction.find({ customerId: req.user._id })
      .populate({
        path: 'appointmentId',
        select: 'appointmentDate timeSlot servicePrice status paymentStatus',
        populate: {
          path: 'serviceId',
          select: 'serviceName category price image',
        },
      })
      .sort({ createdAt: -1 });

    res.json({
      success: true,
      count: transactions.length,
      data: transactions,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Get transaction details by Stripe Session ID (Used on Success Page)
// @route   GET /api/transactions/session/:sessionId
// @access  Private
const getTransactionBySession = async (req, res, next) => {
  try {
    const { sessionId } = req.params;

    const transaction = await Transaction.findOne({ stripeSessionId: sessionId })
      .populate('customerId', 'name email')
      .populate({
        path: 'appointmentId',
        populate: {
          path: 'serviceId',
          select: 'serviceName category price duration image',
        },
      });

    if (transaction) {
      if (
        req.user.role !== 'admin' &&
        transaction.customerId?._id?.toString() !== req.user._id.toString()
      ) {
        return res.status(403).json({
          success: false,
          message: 'Not authorized to view this transaction',
        });
      }

      let stripeSession = null;
      try {
        const stripe = getStripeClient();
        stripeSession = await stripe.checkout.sessions.retrieve(sessionId, {
          expand: ['line_items', 'payment_intent'],
        });
      } catch (stripeErr) {
        // Return DB transaction details even if live Stripe lookup fails
      }

      return res.json({
        success: true,
        data: transaction,
        receipt: buildReceipt(stripeSession, transaction),
      });
    }

    // Verify directly with Stripe in case webhook is slightly delayed
    req.body = { sessionId };
    return checkoutVerify(req, res, next);
  } catch (error) {
    next(error);
  }
};

module.exports = {
  createCheckoutSession,
  checkoutVerify,
  getAllTransactionsAdmin,
  getMyTransactions,
  getTransactionBySession,
};
