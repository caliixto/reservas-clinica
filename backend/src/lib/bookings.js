import { DateTime } from 'luxon';
import { Booking, Clinic, Service } from '../models/index.js';
import { refundDeposit, expireCheckoutSession } from './payments.js';
import { isSlotFree } from './slots.js';
import { notifyClinic } from './notify.js';
import { sendMail } from './mailer.js';
import { buildIcs } from './ics.js';
import { bookingConfirmationEmail } from './emails.js';

// Tiempo que se retiene una hora mientras el paciente paga la señal.
export const HOLD_MINUTES = 15;

/**
 * Libera los huecos de reservas que nunca se pagaron y cierra también su
 * sesión de pago en Stripe, para que no se pueda pagar una hora ya liberada.
 */
export async function expireStaleHolds() {
  const stale = await Booking.find({ status: 'pendiente_pago', holdExpiresAt: { $lt: new Date() } });
  for (const b of stale) {
    const res = await Booking.updateOne(
      { _id: b._id, status: 'pendiente_pago' },
      { $set: { status: 'expirada' } }
    );
    if (res.modifiedCount && b.stripeSessionId) {
      const clinic = await Clinic.findById(b.clinicId);
      await expireCheckoutSession(clinic, b.stripeSessionId);
    }
  }
}

/**
 * Un pago ha llegado para una reserva que ya no es válida (caducada con el hueco
 * ocupado, o cancelada): se devuelve la señal y se avisa a la clínica.
 * Si el reembolso falla, el error se propaga y Stripe reintenta el webhook.
 */
async function refundLatePayment(booking, clinic, paymentIntentId) {
  try {
    await refundDeposit(clinic, paymentIntentId);
  } catch (err) {
    // Si ya estaba devuelto, seguimos; cualquier otro fallo se propaga.
    if (err.code !== 'charge_already_refunded') throw err;
  }
  await Booking.updateOne(
    { _id: booking._id },
    { $set: { status: 'cancelada', stripePaymentIntentId: paymentIntentId } }
  );
  try {
    await notifyClinic(
      clinic,
      'Pago tardío devuelto',
      `${booking.patient.name} (${booking.patient.phone}) pagó cuando la reserva ya no era válida. Señal devuelta.`
    );
  } catch (err) {
    console.error('Error enviando aviso:', err?.message ?? err);
  }
  return null;
}

/** Pasa una reserva a confirmada. Idempotente: Stripe puede repetir el webhook. */
export async function confirmBooking(bookingId, paymentIntentId = null) {
  const current = await Booking.findById(bookingId);
  if (!current) return null;

  const [clinic, service] = await Promise.all([
    Clinic.findById(current.clinicId),
    Service.findById(current.serviceId),
  ]);

  // Pago de una reserva cancelada sin cobrar antes: se devuelve (si ya tiene pago asociado, es un reintento).
  if (current.status === 'cancelada' && !current.stripePaymentIntentId && paymentIntentId) {
    return refundLatePayment(current, clinic, paymentIntentId);
  }

  // Pago tardío: la reserva caducó. Solo se confirma si nadie ha cogido el hueco.
  if (current.status === 'expirada' && !(await isSlotFree(clinic, service, current.start.toISOString()))) {
    return refundLatePayment(current, clinic, paymentIntentId);
  }

  let booking;
  try {
    booking = await Booking.findOneAndUpdate(
      { _id: bookingId, status: { $in: ['pendiente_pago', 'expirada'] } },
      { $set: { status: 'confirmada', stripePaymentIntentId: paymentIntentId, holdExpiresAt: null } },
      { new: true }
    );
  } catch (err) {
    // El índice único salta si el hueco lo ocupó otra reserva justo a la vez.
    if (err.code === 11000) return refundLatePayment(current, clinic, paymentIntentId);
    throw err;
  }

  if (booking) {
    // Sin await: el envío de emails no debe retrasar la respuesta al webhook de Stripe.
    Promise.allSettled([
      notifyClinic(
        clinic,
        'Nueva cita confirmada',
        `${booking.patient.name} (${booking.patient.phone}) · ${service?.name ?? ''} · ${fmt(booking.start, clinic.timezone)}`
      ),
      sendPatientConfirmation(clinic, service, booking),
    ]).then((results) => {
      // Un fallo de email nunca debe romper la confirmación (ni hacer que Stripe reintente el webhook).
      for (const r of results) if (r.status === 'rejected') console.error('Error enviando aviso:', r.reason?.message ?? r.reason);
    });
  }
  return booking;
}

/** Email al paciente con los detalles, el enlace para gestionar la cita y el evento de calendario. */
export async function sendPatientConfirmation(clinic, service, booking) {
  if (!booking.patient.email || !service) return;
  const manageUrl = `${process.env.FRONTEND_URL ?? 'http://localhost:4200'}/c/${clinic.slug}/cita/${booking.cancelToken}`;
  const { subject, text, html } = bookingConfirmationEmail({ clinic, service, booking, manageUrl });
  const ics = buildIcs({
    uid: `${booking._id}@reservas-clinica`,
    start: booking.start,
    end: booking.end,
    summary: `${service.name} · ${clinic.name}`,
    location: clinic.address,
    description: `Gestiona tu cita: ${manageUrl}`,
  });
  await sendMail({
    to: booking.patient.email,
    replyTo: clinic.email, // si el paciente responde al correo, le llega a la clínica
    subject,
    text,
    html,
    attachments: [{ filename: 'cita.ics', content: ics, contentType: 'text/calendar; charset=utf-8; method=PUBLISH' }],
  });
}

/**
 * Cancela una cita aplicando la política de la clínica.
 * - Con antelación suficiente: se devuelve la señal.
 * - Tarde: la clínica se queda la señal y se le avisa (aquí engancharías la lista de espera).
 * - Pendiente de pago: no hay nada cobrado; se cierra también la sesión de pago de Stripe.
 */
export async function cancelBooking(booking, clinic) {
  if (!['confirmada', 'pendiente_pago'].includes(booking.status)) {
    return { ok: false, reason: 'La cita ya no se puede cancelar.' };
  }
  const wasPending = booking.status === 'pendiente_pago';
  const hoursLeft = (booking.start.getTime() - Date.now()) / 36e5;
  const inTime = hoursLeft >= clinic.cancelHours;

  if (wasPending) {
    booking.status = 'cancelada';
    await expireCheckoutSession(clinic, booking.stripeSessionId);
  } else if (inTime) {
    await refundDeposit(clinic, booking.stripePaymentIntentId);
    booking.status = 'cancelada';
  } else {
    booking.status = 'cancelada_tarde';
  }
  await booking.save();

  if (booking.status === 'cancelada_tarde') {
    await notifyClinic(
      clinic,
      'Cancelación tardía: hueco libre',
      `${booking.patient.name} canceló ${fmt(booking.start, clinic.timezone)}. Te quedas la señal.`
    );
  }
  return { ok: true, status: booking.status, refunded: booking.status === 'cancelada' && !wasPending };
}

export function fmt(date, zone) {
  return DateTime.fromJSDate(date, { zone }).setLocale('es').toFormat("cccc d LLL, HH:mm");
}