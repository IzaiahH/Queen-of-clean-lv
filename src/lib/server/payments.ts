import "server-only";
import Stripe from "stripe";
import { db, type Tx } from "@/lib/db";
import type { Actor } from "./audit";
import { audit } from "./audit";
import { appUrl, sendPrivateEmail } from "./email";
import { loadSettings } from "./settings";

/**
 * Card payments (Phase 4).
 *
 * - New customers pay a deposit (default $50) through Stripe Checkout when they book; the card is
 *   saved for later visits. The deposit counts toward the bill.
 * - When a job is marked complete, the saved card is charged for what's still owed.
 * - Late cancellations and lockouts can be charged a share of the visit (default 50%); the deposit
 *   counts toward that fee. Cancelling in time refunds the deposit.
 *
 * Stripe holds the card. We only keep its brand and last four digits for display. Every money
 * movement is written to `payments` (with the Stripe PaymentIntent id, so retries and webhooks never
 * record it twice) and to the audit log.
 */

let client: Stripe | null = null;
let testClient: Stripe | null = null;

/** Tests swap in a fake Stripe client. */
export function setStripeForTests(fake: Stripe | null) {
  testClient = fake;
}

export function stripeConfigured() {
  return Boolean(testClient || (process.env.STRIPE_SECRET_KEY && process.env.STRIPE_WEBHOOK_SECRET));
}

function stripe(): Stripe {
  if (testClient) return testClient;
  if (!process.env.STRIPE_SECRET_KEY) throw new Error("Stripe isn't connected yet (STRIPE_SECRET_KEY is missing).");
  client ??= new Stripe(process.env.STRIPE_SECRET_KEY, { maxNetworkRetries: 2, appInfo: { name: "Queen of Clean LV" } });
  return client;
}

export async function paymentSettings(tx: Tx = db()) {
  const s = await loadSettings(tx);
  return {
    enabled: s.payments.enabled && stripeConfigured(),
    deposit_cents: s.payments.deposit_cents,
    late_fee_percent: s.payments.late_fee_percent,
    notice_hours: s.policies.cancellation_notice_hours,
    business: s.business.name,
  };
}

export type CardOnFile = { payment_method: string; brand: string; last4: string; exp_month: number; exp_year: number; saved_at: string };

const money = (c: number) => `$${(c / 100).toFixed(2).replace(/\.00$/, "")}`;

// ---------------------------------------------------------------------------
// Balances
// ---------------------------------------------------------------------------

/** What a visit costs: the recorded revenue once complete, otherwise the agreed price. */
async function amountDue(tx: Tx, appointmentId: string) {
  const [r] = await tx<{ due: number; paid: number }[]>`
    select coalesce((select revenue_cents from job_records j where j.appointment_id = a.id), a.agreed_price_cents)::int as due,
           coalesce((select sum(amount_cents - refunded_cents) from payments p where p.appointment_id = a.id), 0)::int as paid
      from appointments a where a.id = ${appointmentId}`;
  return r ?? { due: 0, paid: 0 };
}

/** Recomputes unpaid/partial/paid from the payments recorded against a visit (net of refunds). */
export async function refreshPaymentStatus(tx: Tx, appointmentId: string) {
  await tx`
    update appointments a set payment_status = case
        when a.payment_status = 'not_tracked' then 'not_tracked'
        when p.net <= 0 then 'unpaid'
        when p.net >= coalesce((select revenue_cents from job_records j where j.appointment_id = a.id), a.agreed_price_cents) then 'paid'
        when a.status in ('cancelled','no_show') and p.net > 0 then 'paid'
        else 'partial' end
      from (select coalesce(sum(amount_cents - refunded_cents), 0) as net from payments where appointment_id = ${appointmentId}) p
     where a.id = ${appointmentId}`;
}

// ---------------------------------------------------------------------------
// Customers and saved cards
// ---------------------------------------------------------------------------

async function ensureStripeCustomer(customerId: string): Promise<string> {
  const [c] = await db()<{ id: string; full_name: string; email: string | null; phone: string | null; stripe_customer_id: string | null }[]>`
    select id, full_name, email, phone, stripe_customer_id from customers where id = ${customerId}`;
  if (!c) throw new Error("Customer not found");
  if (c.stripe_customer_id) return c.stripe_customer_id;
  const created = await stripe().customers.create(
    { name: c.full_name, email: c.email ?? undefined, phone: c.phone ?? undefined, metadata: { customer_id: c.id } },
    { idempotencyKey: `customer-${c.id}` },
  );
  await db()`update customers set stripe_customer_id = ${created.id} where id = ${c.id} and stripe_customer_id is null`;
  const [again] = await db()<{ stripe_customer_id: string }[]>`select stripe_customer_id from customers where id = ${c.id}`;
  return again.stripe_customer_id;
}

async function saveCard(customerId: string, stripeCustomerId: string, pm: Stripe.PaymentMethod | string | null) {
  if (!pm) return;
  const method = typeof pm === "string" ? await stripe().paymentMethods.retrieve(pm) : pm;
  // Cards and Stripe Link can both be charged after a visit. Link has no card number to show.
  if (!method.card && method.type !== "link") return;
  const card: CardOnFile = method.card
    ? { payment_method: method.id, brand: method.card.brand, last4: method.card.last4, exp_month: method.card.exp_month, exp_year: method.card.exp_year, saved_at: new Date().toISOString() }
    : { payment_method: method.id, brand: "link", last4: "", exp_month: 0, exp_year: 0, saved_at: new Date().toISOString() };
  await stripe().customers.update(stripeCustomerId, { invoice_settings: { default_payment_method: method.id } });
  // Saving a card at checkout comes with the customer's agreement to be charged after visits.
  await db()`update customers set card_on_file = ${db().json(card)}, autopay = true, payment_terms_accepted_at = now() where id = ${customerId}`;
}

// ---------------------------------------------------------------------------
// Checkout links (deposit, card setup, balance)
// ---------------------------------------------------------------------------

type CheckoutKind = "deposit" | "card_setup" | "balance";

async function createCheckout(kind: CheckoutKind, opts: {
  customerId: string; appointmentId: string | null; amountCents: number; description: string; returnPath: string; createdBy: string | null;
}) {
  const { business, late_fee_percent, notice_hours } = await paymentSettings();
  const customer = await ensureStripeCustomer(opts.customerId);
  const [{ email }] = await db()<{ email: string | null }[]>`select email from customers where id = ${opts.customerId}`;
  const [req] = await db()<{ id: string }[]>`
    insert into payment_requests (kind, customer_id, appointment_id, amount_cents, created_by)
    values (${kind}, ${opts.customerId}, ${opts.appointmentId}, ${opts.amountCents}, ${opts.createdBy}) returning id`;
  const metadata = { request_id: req.id, kind, customer_id: opts.customerId, appointment_id: opts.appointmentId ?? "" };
  const terms = `By continuing you agree that ${business} may save this card and charge it for completed cleanings at the agreed price, and up to ${late_fee_percent}% of a visit for cancellations or lockouts with less than ${notice_hours} hours' notice. Deposits count toward your bill and are refunded if you cancel in time. Full terms: ${appUrl("/terms")}`;
  const back = (q: string) => appUrl(`${opts.returnPath}${opts.returnPath.includes("?") ? "&" : "?"}${q}`);
  const session =
    kind === "card_setup"
      ? await stripe().checkout.sessions.create({
          mode: "setup", customer, currency: "usd", metadata, allowed_payment_method_types: ["card", "link"],
          setup_intent_data: { metadata },
          custom_text: { submit: { message: terms } },
          success_url: back("card=saved"), cancel_url: back("card=cancelled"),
        })
      : await stripe().checkout.sessions.create({
          mode: "payment", customer, metadata, allowed_payment_method_types: ["card", "link"],
          line_items: [{ quantity: 1, price_data: { currency: "usd", unit_amount: opts.amountCents, product_data: { name: opts.description } } }],
          payment_intent_data: { setup_future_usage: "off_session", metadata, receipt_email: email ?? undefined, description: opts.description },
          custom_text: { submit: { message: terms } },
          success_url: back("paid=1"), cancel_url: back("paid=cancelled"),
        });
  await db()`update payment_requests set stripe_session_id = ${session.id}, url = ${session.url} where id = ${req.id}`;
  return { id: req.id, url: session.url! };
}

/** At booking: new customers (no saved card) owe a deposit to hold the time. Returns the pay link, or null. */
export async function requestDepositIfNeeded(appointmentId: string, manageToken: string) {
  const ps = await paymentSettings();
  if (!ps.enabled || ps.deposit_cents <= 0) return null;
  const [held] = await db()<{ id: string }[]>`
    update appointments a set deposit_status = 'requested' from customers c
     where a.id = ${appointmentId} and c.id = a.customer_id and c.card_on_file is null and a.deposit_status = 'none' returning a.id`;
  return held ? { url: `/pay/deposit/${manageToken}`, amount_cents: ps.deposit_cents } : null;
}

/** The deposit link for a booked visit (reuses one that's still open). */
export async function depositCheckoutUrl(appointmentId: string, returnPath: string): Promise<{ ok: true; url: string } | { ok: false; error: string }> {
  const ps = await paymentSettings();
  if (!ps.enabled) return { ok: false, error: "Online payments aren't turned on." };
  const [a] = await db()<{ id: string; customer_id: string; deposit_status: string; reference: string; status: string }[]>`
    select id, customer_id, deposit_status, reference, status from appointments where id = ${appointmentId}`;
  if (!a) return { ok: false, error: "Appointment not found" };
  if (a.deposit_status !== "requested") return { ok: false, error: "No deposit is due for this appointment." };
  if (!["pending", "confirmed"].includes(a.status)) return { ok: false, error: "This appointment isn't active." };
  const [open] = await db()<{ url: string }[]>`
    select url from payment_requests where appointment_id = ${a.id} and kind = 'deposit' and status = 'open' and url is not null
       and created_at > now() - interval '20 hours' order by created_at desc limit 1`;
  if (open) return { ok: true, url: open.url };
  const r = await createCheckout("deposit", {
    customerId: a.customer_id, appointmentId: a.id, amountCents: ps.deposit_cents,
    description: `Deposit for cleaning ${a.reference} (credited to your bill)`, returnPath, createdBy: null,
  });
  return { ok: true, url: r.url };
}

/** Staff: a link a customer can use to save a card (no charge). */
export async function cardSetupLink(customerId: string, actor: Actor) {
  const ps = await paymentSettings();
  if (!ps.enabled) return { ok: false as const, error: "Turn on online payments in Settings first." };
  const r = await createCheckout("card_setup", { customerId, appointmentId: null, amountCents: 0, description: "Save a card", returnPath: "/pay/done", createdBy: actor.id });
  await audit(actor, "payment.card_link", "customer", customerId, {});
  return { ok: true as const, url: r.url };
}

/** Staff: a payment link for what's still owed on a visit. */
export async function balanceLink(appointmentId: string, actor: Actor) {
  const ps = await paymentSettings();
  if (!ps.enabled) return { ok: false as const, error: "Turn on online payments in Settings first." };
  const [a] = await db()<{ customer_id: string; reference: string }[]>`select customer_id, reference from appointments where id = ${appointmentId}`;
  if (!a) return { ok: false as const, error: "Appointment not found" };
  const { due, paid } = await amountDue(db(), appointmentId);
  const owed = due - paid;
  if (owed <= 0) return { ok: false as const, error: "Nothing is owed on this visit." };
  const r = await createCheckout("balance", { customerId: a.customer_id, appointmentId, amountCents: owed, description: `Cleaning ${a.reference}`, returnPath: "/pay/done", createdBy: actor.id });
  await audit(actor, "payment.link", "appointment", appointmentId, { amount_cents: owed });
  return { ok: true as const, url: r.url, amount_cents: owed };
}

/** Emails a payment link to the customer (used when an automatic charge fails or there's no card). */
export async function emailPaymentLink(appointmentId: string, url: string, amountCents: number) {
  const [a] = await db()<{ customer_id: string; email: string | null; first: string; reference: string }[]>`
    select a.customer_id, c.email, split_part(c.full_name, ' ', 1) as first, a.reference
      from appointments a join customers c on c.id = a.customer_id where a.id = ${appointmentId}`;
  if (!a?.email) return { status: "skipped" as const };
  const { business } = await paymentSettings();
  return sendPrivateEmail(
    a.email,
    `Payment for your cleaning (${a.reference})`,
    `Hi ${a.first},\n\nThank you for choosing ${business}. The amount due for cleaning ${a.reference} is ${money(amountCents)}.\n\nPay securely here: ${url}\n\nQuestions? Just reply to this email.\n\n${business}`,
    { customer_id: a.customer_id, appointment_id: appointmentId },
    "payment_link",
  );
}

/** Emails a "save your card" link to the customer. */
export async function emailCardLink(customerId: string, url: string) {
  const [c] = await db()<{ email: string | null; first: string }[]>`select email, split_part(full_name, ' ', 1) as first from customers where id = ${customerId}`;
  if (!c?.email) return { status: "skipped" as const };
  const { business, late_fee_percent, notice_hours } = await paymentSettings();
  return sendPrivateEmail(
    c.email,
    `Save a card for your cleanings`,
    `Hi ${c.first},\n\nTo make paying easier, you can save a card with ${business}. It's charged after each cleaning at the agreed price, and Stripe emails you a receipt every time. Late cancellations or lockouts (less than ${notice_hours} hours' notice) may be charged up to ${late_fee_percent}% of the visit.\n\nSave your card securely here (nothing is charged now): ${url}\n\nQuestions? Just reply to this email.\n\n${business}`,
    { customer_id: customerId },
    "card_link",
  );
}

export async function setAutopay(customerId: string, on: boolean, actor: Actor) {
  const [c] = await db()<{ card_on_file: CardOnFile | null }[]>`select card_on_file from customers where id = ${customerId}`;
  if (!c) return { ok: false as const, error: "Customer not found" };
  if (on && !c.card_on_file) return { ok: false as const, error: "The customer needs to save a card first." };
  await db()`update customers set autopay = ${on} where id = ${customerId}`;
  await audit(actor, on ? "payment.autopay_on" : "payment.autopay_off", "customer", customerId, {});
  return { ok: true as const, message: on ? "Automatic charging is on." : "Automatic charging is off. The card stays saved." };
}

export async function removeCard(customerId: string, actor: Actor) {
  const [c] = await db()<{ card_on_file: CardOnFile | null }[]>`select card_on_file from customers where id = ${customerId}`;
  if (!c?.card_on_file) return { ok: false as const, error: "No saved card." };
  try {
    await stripe().paymentMethods.detach(c.card_on_file.payment_method);
  } catch (e) {
    const code = (e as Stripe.errors.StripeError)?.code;
    if (code !== "resource_missing" && !/not attached/i.test((e as Error).message)) return { ok: false as const, error: (e as Error).message };
  }
  await db()`update customers set card_on_file = null, autopay = false where id = ${customerId}`;
  await audit(actor, "payment.card_removed", "customer", customerId, {});
  return { ok: true as const, message: "Card removed." };
}

// ---------------------------------------------------------------------------
// Recording money
// ---------------------------------------------------------------------------

async function recordStripePayment(tx: Tx, p: {
  customerId: string; appointmentId: string | null; amountCents: number; kind: "payment" | "deposit" | "cancellation_fee";
  paymentIntentId: string; notes: string; recordedBy: string | null;
}) {
  const [row] = await tx<{ id: string }[]>`
    insert into payments (customer_id, appointment_id, amount_cents, method, kind, stripe_payment_intent_id, provider_ref, notes, recorded_by)
    values (${p.customerId}, ${p.appointmentId}, ${p.amountCents}, 'stripe', ${p.kind}, ${p.paymentIntentId}, ${p.paymentIntentId}, ${p.notes}, ${p.recordedBy})
    on conflict (stripe_payment_intent_id) where stripe_payment_intent_id is not null do nothing
    returning id`;
  if (p.appointmentId) await refreshPaymentStatus(tx, p.appointmentId);
  return row?.id ?? null;
}

type ChargeResult = { ok: true; message: string; charged_cents: number } | { ok: false; error: string; needs_link?: boolean };

/** Charges the customer's saved card off-session. Never throws for a declined card. */
async function chargeSavedCard(opts: {
  appointmentId: string; amountCents: number; kind: "payment" | "cancellation_fee"; description: string; idempotencyKey: string; actor: Actor;
}): Promise<ChargeResult> {
  const [c] = await db()<{ customer_id: string; stripe_customer_id: string | null; card_on_file: CardOnFile | null; email: string | null }[]>`
    select c.id as customer_id, c.stripe_customer_id, c.card_on_file, c.email
      from appointments a join customers c on c.id = a.customer_id where a.id = ${opts.appointmentId}`;
  if (!c?.stripe_customer_id || !c.card_on_file) return { ok: false, error: "No saved card for this customer.", needs_link: true };
  try {
    const pi = await stripe().paymentIntents.create(
      {
        amount: opts.amountCents, currency: "usd", customer: c.stripe_customer_id, payment_method: c.card_on_file.payment_method,
        off_session: true, confirm: true, description: opts.description, receipt_email: c.email ?? undefined,
        metadata: { appointment_id: opts.appointmentId, customer_id: c.customer_id, kind: opts.kind },
      },
      { idempotencyKey: opts.idempotencyKey },
    );
    if (pi.status !== "succeeded") return { ok: false, error: `The card charge is ${pi.status.replace(/_/g, " ")}.`, needs_link: true };
    await db().begin(async (tx) => {
      await recordStripePayment(tx, {
        customerId: c.customer_id, appointmentId: opts.appointmentId, amountCents: pi.amount_received || opts.amountCents, kind: opts.kind,
        paymentIntentId: pi.id, notes: opts.description, recordedBy: opts.actor.id,
      });
      if (opts.kind === "payment") await tx`update appointments set deposit_status = 'applied' where id = ${opts.appointmentId} and deposit_status = 'paid'`;
      await tx`update appointments set needs_attention = null where id = ${opts.appointmentId} and needs_attention like 'Card charge failed%'`;
      await audit(opts.actor, opts.kind === "payment" ? "payment.charge" : "payment.fee", "appointment", opts.appointmentId, { amount_cents: opts.amountCents, payment_intent: pi.id }, tx);
    });
    return { ok: true, message: `Charged ${money(opts.amountCents)} to ${cardLabel(c.card_on_file)}.`, charged_cents: opts.amountCents };
  } catch (e) {
    const err = e as Stripe.errors.StripeError;
    const reason = err?.type === "StripeCardError" ? (err.message ?? "The card was declined.") : "The card couldn't be charged right now.";
    await db()`update appointments set needs_attention = ${`Card charge failed: ${reason}`.slice(0, 300)} where id = ${opts.appointmentId}`;
    await audit(opts.actor, "payment.charge_failed", "appointment", opts.appointmentId, { amount_cents: opts.amountCents, code: err?.code ?? null });
    return { ok: false, error: reason, needs_link: true };
  }
}

function cardExp(card: CardOnFile) {
  return card.exp_month ? `${card.exp_month}/${String(card.exp_year).slice(-2)}` : null;
}

export function cardLabel(card: CardOnFile | null) {
  if (!card) return "no card";
  if (card.brand === "link") return "Stripe Link";
  return `${card.brand.charAt(0).toUpperCase()}${card.brand.slice(1)} •••• ${card.last4}`;
}

/**
 * After a job is marked complete: charge the saved card for what's still owed (deposit already
 * counts). If there's no card or it's declined, email the customer a payment link instead.
 */
export async function chargeAfterVisit(appointmentId: string, actor: Actor): Promise<{ message: string } | null> {
  const ps = await paymentSettings();
  if (!ps.enabled) return null;
  const [a] = await db()<{ reference: string; autopay: boolean; payment_status: string }[]>`
    select a.reference, c.autopay, a.payment_status from appointments a join customers c on c.id = a.customer_id where a.id = ${appointmentId}`;
  if (!a || a.payment_status === "not_tracked") return null;
  const { due, paid } = await amountDue(db(), appointmentId);
  const owed = due - paid;
  if (owed <= 0) return { message: "Already paid in full." };
  if (!a.autopay) return { message: `${money(owed)} still owed. This customer isn't set up for automatic card payments; send a payment link or record a payment.` };
  const r = await chargeSavedCard({
    appointmentId, amountCents: owed, kind: "payment", description: `Cleaning ${a.reference}`,
    idempotencyKey: `visit-${appointmentId}-${due}-${paid}`, actor,
  });
  if (r.ok) return { message: r.message };
  const link = await balanceLink(appointmentId, actor);
  if (link.ok) {
    const sent = await emailPaymentLink(appointmentId, link.url, link.amount_cents);
    return { message: `Card charge failed (${r.error}) ${sent.status === "sent" ? "We emailed the customer a payment link." : "Send them a payment link from this page."}` };
  }
  return { message: `Card charge failed: ${r.error}` };
}

/** Staff: charge the saved card now for what's owed on a visit. */
export async function chargeOwedNow(appointmentId: string, actor: Actor): Promise<ChargeResult> {
  const ps = await paymentSettings();
  if (!ps.enabled) return { ok: false, error: "Turn on online payments in Settings first." };
  const [a] = await db()<{ reference: string }[]>`select reference from appointments where id = ${appointmentId}`;
  if (!a) return { ok: false, error: "Appointment not found" };
  const { due, paid } = await amountDue(db(), appointmentId);
  const owed = due - paid;
  if (owed <= 0) return { ok: false, error: "Nothing is owed on this visit." };
  return chargeSavedCard({ appointmentId, amountCents: owed, kind: "payment", description: `Cleaning ${a.reference}`, idempotencyKey: `visit-${appointmentId}-${due}-${paid}`, actor });
}

// ---------------------------------------------------------------------------
// Cancellations, lockouts and refunds
// ---------------------------------------------------------------------------

/** Whether a cancellation at this moment is inside the notice window. */
export function isLateCancellation(startsAt: Date, noticeHours: number, now = new Date()) {
  return startsAt.getTime() - now.getTime() < noticeHours * 3_600_000;
}

/** The fee for a late cancellation or lockout, and how much of it the deposit already covers. */
export function lateFeeBreakdown(agreedCents: number, feePercent: number, depositPaidCents: number) {
  const fee = Math.round((agreedCents * feePercent) / 100);
  const covered = Math.min(fee, depositPaidCents);
  return { fee, covered_by_deposit: covered, to_charge: fee - covered };
}

async function depositPayment(appointmentId: string) {
  const [p] = await db()<{ id: string; amount_cents: number; refunded_cents: number; stripe_payment_intent_id: string | null }[]>`
    select id, amount_cents, refunded_cents, stripe_payment_intent_id from payments
     where appointment_id = ${appointmentId} and kind = 'deposit' order by received_at desc limit 1`;
  return p ?? null;
}

/**
 * Called when a visit is cancelled. In time: refund the deposit. Late: keep the deposit toward
 * the fee (the rest of the fee is a separate, explicit staff action).
 */
export async function settleDepositOnCancel(appointmentId: string, actor: Actor, late: boolean): Promise<string | null> {
  if (!(await paymentSettings()).enabled) return null;
  const dep = await depositPayment(appointmentId);
  if (!dep || dep.amount_cents - dep.refunded_cents <= 0) return null;
  if (late) {
    await db()`update appointments set deposit_status = 'forfeited' where id = ${appointmentId}`;
    await audit(actor, "payment.deposit_kept", "appointment", appointmentId, { amount_cents: dep.amount_cents });
    return `The ${money(dep.amount_cents)} deposit was kept (late cancellation).`;
  }
  const r = await refundPayment(dep.id, dep.amount_cents - dep.refunded_cents, actor, "Cancelled with enough notice");
  if (r.ok) await db()`update appointments set deposit_status = 'refunded' where id = ${appointmentId}`;
  return r.ok ? `The deposit was refunded.` : `The deposit couldn't be refunded automatically: ${r.error}`;
}

/** Staff: charge the late-cancellation / lockout fee (deposit counts toward it). */
export async function chargeLateFee(appointmentId: string, actor: Actor): Promise<ChargeResult> {
  const ps = await paymentSettings();
  if (!ps.enabled) return { ok: false, error: "Turn on online payments in Settings first." };
  const [a] = await db()<{ reference: string; agreed_price_cents: number; status: string }[]>`
    select reference, agreed_price_cents, status from appointments where id = ${appointmentId}`;
  if (!a) return { ok: false, error: "Appointment not found" };
  if (!["cancelled", "no_show"].includes(a.status)) return { ok: false, error: "Mark the visit cancelled or no-show (lockout) first." };
  const [{ fees }] = await db()<{ fees: number }[]>`
    select count(*)::int as fees from payments where appointment_id = ${appointmentId} and kind = 'cancellation_fee'`;
  if (fees > 0) return { ok: false, error: "A fee has already been charged for this visit." };
  const dep = await depositPayment(appointmentId);
  const depNet = dep ? dep.amount_cents - dep.refunded_cents : 0;
  const b = lateFeeBreakdown(a.agreed_price_cents, ps.late_fee_percent, depNet);
  if (dep && depNet > 0) await db()`update appointments set deposit_status = 'forfeited' where id = ${appointmentId}`;
  if (b.to_charge <= 0) return { ok: true, message: `The ${money(b.fee)} fee is covered by the deposit.`, charged_cents: 0 };
  return chargeSavedCard({
    appointmentId, amountCents: b.to_charge, kind: "cancellation_fee",
    description: `Late cancellation / lockout fee for ${a.reference}`, idempotencyKey: `fee-${appointmentId}`, actor,
  });
}

/** Staff: refund all or part of a Stripe payment. */
export async function refundPayment(paymentId: string, amountCents: number, actor: Actor, reason: string): Promise<{ ok: true; message: string } | { ok: false; error: string }> {
  const [p] = await db()<{ id: string; appointment_id: string | null; amount_cents: number; refunded_cents: number; stripe_payment_intent_id: string | null }[]>`
    select id, appointment_id, amount_cents, refunded_cents, stripe_payment_intent_id from payments where id = ${paymentId}`;
  if (!p) return { ok: false, error: "Payment not found" };
  if (!p.stripe_payment_intent_id) return { ok: false, error: "Only card payments made through the website can be refunded here." };
  const left = p.amount_cents - p.refunded_cents;
  if (amountCents <= 0 || amountCents > left) return { ok: false, error: `You can refund up to ${money(left)}.` };
  try {
    await stripe().refunds.create(
      { payment_intent: p.stripe_payment_intent_id, amount: amountCents, metadata: { payment_id: p.id, reason: reason.slice(0, 200) } },
      { idempotencyKey: `refund-${p.id}-${p.refunded_cents}-${amountCents}` },
    );
  } catch (e) {
    return { ok: false, error: (e as Error).message || "Stripe refused the refund." };
  }
  await db().begin(async (tx) => {
    const [after] = await tx<{ kind: string; left: number }[]>`
      update payments set refunded_cents = least(amount_cents, refunded_cents + ${amountCents}) where id = ${p.id}
      returning kind, amount_cents - refunded_cents as left`;
    if (p.appointment_id && after?.kind === "deposit" && after.left <= 0) await tx`update appointments set deposit_status = 'refunded' where id = ${p.appointment_id}`;
    if (p.appointment_id) await refreshPaymentStatus(tx, p.appointment_id);
    await audit(actor, "payment.refund", "payment", p.id, { amount_cents: amountCents, reason }, tx);
  });
  return { ok: true, message: `Refunded ${money(amountCents)}. It takes 5–10 days to reach the customer's card.` };
}

// ---------------------------------------------------------------------------
// Webhooks
// ---------------------------------------------------------------------------

export function verifyWebhook(rawBody: string, signature: string | null): Stripe.Event {
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret) throw new Error("STRIPE_WEBHOOK_SECRET is not set");
  if (!signature) throw new Error("Missing Stripe signature");
  return stripe().webhooks.constructEvent(rawBody, signature, secret);
}

const SYSTEM: Actor = { id: null, label: "Stripe" };

/** Handles one verified Stripe event. Safe to call more than once for the same event. */
export async function handleStripeEvent(event: Stripe.Event): Promise<"processed" | "duplicate" | "ignored"> {
  const [fresh] = await db()<{ id: string }[]>`
    insert into stripe_events (id, type) values (${event.id}, ${event.type}) on conflict (id) do nothing returning id`;
  if (!fresh) return "duplicate";
  try {
    switch (event.type) {
      case "checkout.session.completed":
      case "checkout.session.async_payment_succeeded":
        await checkoutCompleted(event.data.object as Stripe.Checkout.Session);
        return "processed";
      case "checkout.session.expired":
        await db()`update payment_requests set status = 'expired' where stripe_session_id = ${(event.data.object as Stripe.Checkout.Session).id} and status = 'open'`;
        return "processed";
      case "charge.refunded":
        await chargeRefunded(event.data.object as Stripe.Charge);
        return "processed";
      default:
        return "ignored";
    }
  } catch (e) {
    // Let Stripe retry: forget that we saw it.
    await db()`delete from stripe_events where id = ${event.id}`;
    throw e;
  }
}

async function checkoutCompleted(s: Stripe.Checkout.Session) {
  const full = await stripe().checkout.sessions.retrieve(s.id, { expand: ["payment_intent.payment_method", "setup_intent.payment_method"] });
  const [req] = await db()<{ id: string; kind: CheckoutKind; customer_id: string; appointment_id: string | null; status: string }[]>`
    select id, kind, customer_id, appointment_id, status from payment_requests where stripe_session_id = ${full.id}`;
  if (!req) return;
  const stripeCustomer = typeof full.customer === "string" ? full.customer : full.customer?.id;
  if (full.mode === "setup") {
    const si = full.setup_intent as Stripe.SetupIntent | null;
    if (stripeCustomer && si) await saveCard(req.customer_id, stripeCustomer, si.payment_method as Stripe.PaymentMethod | string | null);
    await db()`update payment_requests set status = 'completed', completed_at = now() where id = ${req.id}`;
    await audit(SYSTEM, "payment.card_saved", "customer", req.customer_id, {});
    return;
  }
  if (full.payment_status !== "paid") return;
  const pi = full.payment_intent as Stripe.PaymentIntent | null;
  if (!pi) return;
  if (stripeCustomer) await saveCard(req.customer_id, stripeCustomer, pi.payment_method as Stripe.PaymentMethod | string | null);
  await db().begin(async (tx) => {
    await recordStripePayment(tx, {
      customerId: req.customer_id, appointmentId: req.appointment_id, amountCents: pi.amount_received || full.amount_total || 0,
      kind: req.kind === "deposit" ? "deposit" : "payment", paymentIntentId: pi.id,
      notes: req.kind === "deposit" ? "Online deposit" : "Online payment", recordedBy: null,
    });
    await tx`update payment_requests set status = 'completed', completed_at = now() where id = ${req.id}`;
    if (req.kind === "deposit" && req.appointment_id) await tx`update appointments set deposit_status = 'paid' where id = ${req.appointment_id} and deposit_status = 'requested'`;
    await audit(SYSTEM, req.kind === "deposit" ? "payment.deposit" : "payment.online", req.appointment_id ? "appointment" : "customer", req.appointment_id ?? req.customer_id, { amount_cents: pi.amount_received, payment_intent: pi.id }, tx);
  });
}

async function chargeRefunded(ch: Stripe.Charge) {
  const piId = typeof ch.payment_intent === "string" ? ch.payment_intent : ch.payment_intent?.id;
  if (!piId) return;
  await db().begin(async (tx) => {
    const [p] = await tx<{ id: string; appointment_id: string | null }[]>`
      update payments set refunded_cents = least(amount_cents, ${ch.amount_refunded}) where stripe_payment_intent_id = ${piId} returning id, appointment_id`;
    if (p?.appointment_id) await refreshPaymentStatus(tx, p.appointment_id);
  });
}

// ---------------------------------------------------------------------------
// Admin view
// ---------------------------------------------------------------------------

export async function appointmentPayments(appointmentId: string) {
  const ps = await paymentSettings();
  const [a] = await db()<{ status: string; deposit_status: string; payment_status: string; agreed_price_cents: number; customer_id: string; card_on_file: CardOnFile | null; autopay: boolean; email: string | null }[]>`
    select a.status, a.deposit_status, a.payment_status, a.agreed_price_cents, a.customer_id, c.card_on_file, c.autopay, c.email
      from appointments a join customers c on c.id = a.customer_id where a.id = ${appointmentId}`;
  if (!a) return null;
  const payments = await db()<{ id: string; amount_cents: number; refunded_cents: number; kind: string; method: string; received_at: Date; online: boolean; notes: string }[]>`
    select id, amount_cents, refunded_cents, kind, method, received_at, stripe_payment_intent_id is not null as online, coalesce(notes, '') as notes
      from payments where appointment_id = ${appointmentId} order by received_at`;
  const { due, paid } = await amountDue(db(), appointmentId);
  const depositNet = payments.filter((p) => p.kind === "deposit").reduce((t, p) => t + p.amount_cents - p.refunded_cents, 0);
  const hasFee = payments.some((p) => p.kind === "cancellation_fee");
  return {
    enabled: ps.enabled, late_fee_percent: ps.late_fee_percent, deposit_cents: ps.deposit_cents,
    status: a.status, deposit_status: a.deposit_status, payment_status: a.payment_status, customer_id: a.customer_id,
    card: a.card_on_file ? { label: cardLabel(a.card_on_file), exp: cardExp(a.card_on_file) } : null,
    autopay: a.autopay, has_email: Boolean(a.email),
    due_cents: due, paid_cents: paid, owed_cents: Math.max(0, due - paid),
    late_fee: hasFee ? null : lateFeeBreakdown(a.agreed_price_cents, ps.late_fee_percent, depositNet),
    payments: payments.map((p) => ({ ...p, received_at: p.received_at.toISOString() })),
  };
}
export type AppointmentPayments = NonNullable<Awaited<ReturnType<typeof appointmentPayments>>>;

export async function customerCard(customerId: string) {
  const ps = await paymentSettings();
  const [c] = await db()<{ card_on_file: CardOnFile | null; autopay: boolean; payment_terms_accepted_at: Date | null }[]>`
    select card_on_file, autopay, payment_terms_accepted_at from customers where id = ${customerId}`;
  if (!c) return null;
  return {
    enabled: ps.enabled,
    label: c.card_on_file ? cardLabel(c.card_on_file) : null,
    exp: c.card_on_file ? cardExp(c.card_on_file) : null,
    autopay: c.autopay,
    terms_accepted_at: c.payment_terms_accepted_at?.toISOString() ?? null,
  };
}
export type CustomerCardInfo = NonNullable<Awaited<ReturnType<typeof customerCard>>>;
