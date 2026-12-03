import express from 'express';
import { handleStripeWebhook } from '../utils/stripe.js';

const router = express.Router();

// Mounted behind express.raw() so Stripe signature verification works.
router.post('/', handleStripeWebhook);

export default router;
