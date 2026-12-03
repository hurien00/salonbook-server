import { ObjectId } from 'mongodb';
import { getCollections } from '../db/collections.js';

export function buildCustomerQuery(currentUser) {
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

export function idVariants(values) {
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

export function normalizeStatus(value, fallback) {
  const status = String(value || fallback).trim().toLowerCase();
  return status || fallback;
}

export async function enrichAppointments(appointments) {
  const { servicesCollection, usersCollection } = getCollections();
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

export async function enrichTransactions(transactions) {
  const { appointmentsCollection, usersCollection } = getCollections();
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
