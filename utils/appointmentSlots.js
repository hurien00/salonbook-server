/**
 * Appointment slots accepted by the booking form.
 *
 * Keep this list in sync with `PREDEFINED_TIME_SLOTS` on the client
 * (`app/services/[id]/page.tsx`). Validating here prevents clients from
 * bypassing the UI and booking arbitrary strings.
 */
export const APPOINTMENT_TIME_SLOTS = [
  '09:00 AM - 10:00 AM',
  '10:00 AM - 11:00 AM',
  '11:30 AM - 12:30 PM',
  '01:00 PM - 02:00 PM',
  '02:30 PM - 03:30 PM',
  '04:00 PM - 05:00 PM',
  '05:30 PM - 06:30 PM',
  '07:00 PM - 08:00 PM',
];

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function todayIsoDate() {
  return new Date().toISOString().slice(0, 10);
}

/**
 * Returns an error message when the date/slot pair is invalid, otherwise null.
 */
export function validateAppointmentSlot(appointmentDate, timeSlot) {
  const cleanDate = String(appointmentDate || '').trim();
  const cleanSlot = String(timeSlot || '').trim();

  if (!DATE_PATTERN.test(cleanDate)) {
    return 'Appointment date must use the YYYY-MM-DD format';
  }

  const parsed = new Date(`${cleanDate}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== cleanDate) {
    return 'Appointment date is not a valid calendar date';
  }

  if (cleanDate < todayIsoDate()) {
    return 'Appointment date cannot be in the past';
  }

  if (!APPOINTMENT_TIME_SLOTS.includes(cleanSlot)) {
    return 'Please choose one of the available time slots';
  }

  return null;
}

export function isAppointmentTimeSlot(value) {
  return APPOINTMENT_TIME_SLOTS.includes(String(value || '').trim());
}
