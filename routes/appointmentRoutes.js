import express from 'express';
import { ObjectId } from 'mongodb';
import {
  getSessionUser as resolveRequestUser,
  requireAdmin,
} from '../middleware/authMiddleware.js';
import { getCollections } from '../db/collections.js';
import {
  buildCustomerQuery,
  enrichAppointments,
  normalizeStatus,
} from '../utils/appointmentHelpers.js';
import { validateAppointmentSlot } from '../utils/appointmentSlots.js';

const router = express.Router();

// Customer appointment stats
router.get('/appointments/stats/customer', async (req, res) => {
  const { appointmentsCollection } = getCollections();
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
router.get('/appointments/stats/admin', requireAdmin, async (_req, res) => {
  const { usersCollection, servicesCollection, appointmentsCollection, transactionsCollection } =
    getCollections();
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

// Create appointment request (Authenticated Customers only)
router.post('/appointments', async (req, res) => {
  const { servicesCollection, appointmentsCollection } = getCollections();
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

    const slotError = validateAppointmentSlot(appointmentDate, timeSlot);
    if (slotError) {
      return res.status(400).json({ success: false, message: slotError });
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
      appointmentDate: cleanDate,
      timeSlot: cleanSlot,
      status: { $in: ['Pending', 'Confirmed', 'pending', 'confirmed'] },
    });

    if (duplicateActive) {
      return res.status(409).json({
        success: false,
        message: 'This date and time slot is already booked',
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
router.get('/appointments/admin/all', requireAdmin, async (req, res) => {
  const { appointmentsCollection } = getCollections();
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
    return res.status(500).json({ success: false, message: 'Failed to load appointments' });
  }
});

// Get appointments (Admin: all; Customer: own)
router.get('/appointments', async (req, res) => {
  const { appointmentsCollection } = getCollections();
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
router.patch('/appointments/:id/confirm', requireAdmin, async (req, res) => {
  const { appointmentsCollection } = getCollections();
  try {
    const { id } = req.params;
    if (!ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: 'Invalid appointment ID' });
    }

    const appointment = await appointmentsCollection.findOne({ _id: new ObjectId(id) });
    if (!appointment) {
      return res.status(404).json({ success: false, message: 'Appointment not found' });
    }
    if (normalizeStatus(appointment.status, 'pending') !== 'pending') {
      return res.status(400).json({
        success: false,
        message: 'Only pending appointments can be confirmed',
      });
    }

    // Conditional update prevents a concurrent request from confirming twice.
    const updated = await appointmentsCollection.findOneAndUpdate(
      {
        _id: new ObjectId(id),
        status: { $in: ['pending', 'Pending'] },
      },
      { $set: { status: 'confirmed', updatedAt: new Date() } },
      { returnDocument: 'after' },
    );
    const updatedAppointment = updated?.value || updated;
    if (!updatedAppointment) {
      return res.status(400).json({
        success: false,
        message: 'Only pending appointments can be confirmed',
      });
    }
    const [data] = await enrichAppointments([updatedAppointment]);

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
router.patch('/appointments/:id/admin-cancel', requireAdmin, async (req, res) => {
  const { appointmentsCollection } = getCollections();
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
router.patch('/appointments/:id/status', async (req, res) => {
  const { appointmentsCollection } = getCollections();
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
      if (
        targetStatus === 'confirmed' &&
        normalizeStatus(appointment.status, 'pending') !== 'pending'
      ) {
        return res.status(400).json({
          success: false,
          message: 'Only pending appointments can be confirmed',
        });
      }

      const filter = { _id: new ObjectId(id) };
      if (targetStatus === 'confirmed') {
        // Conditional update prevents a concurrent request from confirming twice.
        filter.status = { $in: ['pending', 'Pending'] };
      }

      const updated = await appointmentsCollection.findOneAndUpdate(
        filter,
        { $set: { status: targetStatus, updatedAt: new Date() } },
        { returnDocument: 'after' },
      );
      const updatedAppointment = updated?.value || updated;
      if (!updatedAppointment) {
        return res.status(400).json({
          success: false,
          message: 'Only pending appointments can be confirmed',
        });
      }
      const [data] = await enrichAppointments([updatedAppointment]);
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

export default router;
