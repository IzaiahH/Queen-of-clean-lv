import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type Stripe from "stripe";
import { db } from "@/lib/db";
import { submitBookingRequest } from "@/lib/server/booking";
import { cancelAppointment, completeAppointment } from "@/lib/server/appointments";
import {
  chargeLateFee, depositCheckoutUrl, handleStripeEvent, refundPayment, setStripeForTests,
} from "@/lib/server/payments";
import { saveSetting } from "@/lib/server/settings";
import { OWNER, bookingRequest, makeCleaner, resetData, weekdayAt } from "./helpers";

/** A small in-memory stand-in for the parts of Stripe the app uses. */
function fakeStripe() {
  const state = {
    decline: false,
    sessions: new Map<string, Record<string, unknown>>(),
    intents: [] as { id: string; amount: number; customer: string; off_session: boolean; key?: string }[],
    refunds: [] as { payment_intent: string; amount: number }[],
    n: 0,
  };
  const id = (p: string) => `${p}_${++state.n}`;
  const card = (pmId: string) => ({ id: pmId, card: { brand: "visa", last4: "4242", exp_month: 12, exp_year: 2030 } });
  const byKey = new Map<string, unknown>();
  const client = {
    customers: {
      create: async () => ({ id: id("cus") }),
      update: async () => ({}),
    },
    paymentMethods: {
      retrieve: async (pm: string) => card(pm),
      detach: async () => ({}),
    },
    checkout: {
      sessions: {
        create: async (p: Record<string, unknown>) => {
          const s = { ...p, id: id("cs"), url: `https://checkout.stripe.test/${state.n}` };
          state.sessions.set(s.id, s);
          return s;
        },
        retrieve: async (sid: string) => {
          const s = state.sessions.get(sid)!;
          const amount = ((s.line_items as { price_data: { unit_amount: number } }[] | undefined)?.[0]?.price_data.unit_amount) ?? 0;
          return s.mode === "setup"
            ? { ...s, setup_intent: { id: id("seti"), payment_method: card(id("pm")) } }
            : { ...s, payment_status: "paid", amount_total: amount, payment_intent: { id: `pi_for_${sid}`, amount_received: amount, payment_method: card(id("pm")) } };
        },
      },
    },
    paymentIntents: {
      create: async (p: { amount: number; customer: string; off_session: boolean }, opts?: { idempotencyKey?: string }) => {
        if (opts?.idempotencyKey && byKey.has(opts.idempotencyKey)) return byKey.get(opts.idempotencyKey);
        if (state.decline) {
          const err = Object.assign(new Error("Your card was declined."), { type: "StripeCardError", code: "card_declined" });
          throw err;
        }
        const pi = { id: id("pi"), status: "succeeded", amount: p.amount, amount_received: p.amount };
        state.intents.push({ id: pi.id, amount: p.amount, customer: p.customer, off_session: p.off_session, key: opts?.idempotencyKey });
        if (opts?.idempotencyKey) byKey.set(opts.idempotencyKey, pi);
        return pi;
      },
    },
    refunds: {
      create: async (p: { payment_intent: string; amount: number }) => {
        state.refunds.push(p);
        return { id: id("re") };
      },
    },
  };
  return { client: client as unknown as Stripe, state };
}

let stripe = fakeStripe();
const event = (type: string, object: unknown) => ({ id: `evt_${Math.random().toString(36).slice(2)}`, type, data: { object } }) as unknown as Stripe.Event;

async function enablePayments(on = true) {
  await saveSetting("payments", { enabled: on, deposit_cents: 5000, late_fee_percent: 50 }, null);
}

async function book(daysAhead = 8, email?: string) {
  const r = await submitBookingRequest(bookingRequest(weekdayAt(daysAhead, 10), email ? { email, name: "Riley Example" } : {}));
  if (!r.ok || r.kind !== "appointment") throw new Error("booking failed");
  const [a] = await db()<{ id: string; agreed_price_cents: number; customer_id: string }[]>`select id, agreed_price_cents, customer_id from appointments where reference = ${r.reference}`;
  return { r, a };
}

/** Pays the deposit the way Stripe would: checkout session, then the webhook. */
async function payDeposit(appointmentId: string) {
  const link = await depositCheckoutUrl(appointmentId, "/manage/test");
  if (!link.ok) throw new Error(link.error);
  const sid = [...stripe.state.sessions.keys()].at(-1)!;
  const e = event("checkout.session.completed", { id: sid });
  expect(await handleStripeEvent(e)).toBe("processed");
  return e;
}

async function moveToPast(appointmentId: string) {
  await db()`update appointments set status = 'confirmed', starts_at = now() - interval '4 hours', ends_at = now() - interval '2 hours' where id = ${appointmentId}`;
}

async function complete(appointmentId: string, cleanerId: string, revenue: number) {
  return completeAppointment(appointmentId, OWNER, {
    actual_minutes: 120, revenue_cents: revenue, supplies_cents: 0, other_cost_cents: 0, notes: "", checklist_done: [],
    labor: [{ cleaner_id: cleanerId, minutes: 120, clock_in: null, clock_out: null }],
  });
}

describe("card payments (Stripe)", () => {
  let cleaner = "";
  beforeEach(async () => {
    await resetData();
    cleaner = await makeCleaner();
    stripe = fakeStripe();
    setStripeForTests(stripe.client);
  });
  afterAll(() => setStripeForTests(null));

  it("doesn't ask returning customers with a saved card for another deposit", async () => {
    await enablePayments();
    const first = await book(8);
    await payDeposit(first.a.id);
    const again = await book(9);
    if (!again.r.ok || again.r.kind !== "appointment") return;
    expect(again.r.deposit_url).toBeNull();
  });

  it("asks new customers for a deposit only when payments are on", async () => {
    const off = await book(8);
    expect(off.r.ok && "deposit_url" in off.r && off.r.deposit_url).toBeFalsy();
    await enablePayments();
    const on = await book(9);
    if (!on.r.ok || on.r.kind !== "appointment") return;
    expect(on.r.deposit_url).toMatch(/^\/pay\/deposit\//);
    expect(on.r.deposit_cents).toBe(5000);
    const [a] = await db()<{ deposit_status: string }[]>`select deposit_status from appointments where id = ${on.a.id}`;
    expect(a.deposit_status).toBe("requested");
  });

  it("records the deposit once, saves the card and turns on automatic charging", async () => {
    await enablePayments();
    const { a } = await book();
    const e = await payDeposit(a.id);
    expect(await handleStripeEvent(e)).toBe("duplicate");
    const pays = await db()<{ amount_cents: number; kind: string }[]>`select amount_cents, kind from payments where appointment_id = ${a.id}`;
    expect(pays).toEqual([{ amount_cents: 5000, kind: "deposit" }]);
    const [c] = await db()<{ autopay: boolean; card_on_file: { last4: string }; payment_terms_accepted_at: Date | null }[]>`
      select autopay, card_on_file, payment_terms_accepted_at from customers where id = ${a.customer_id}`;
    expect(c.autopay).toBe(true);
    expect(c.card_on_file.last4).toBe("4242");
    expect(c.payment_terms_accepted_at).not.toBeNull();
    const [s] = await db()<{ deposit_status: string; payment_status: string }[]>`select deposit_status, payment_status from appointments where id = ${a.id}`;
    expect(s).toEqual({ deposit_status: "paid", payment_status: "partial" });
    // Checkout saved the card for later, off-session charges.
    const session = [...stripe.state.sessions.values()].at(-1) as { payment_intent_data: { setup_future_usage: string }; allowed_payment_method_types: string[] };
    expect(session.payment_intent_data.setup_future_usage).toBe("off_session");
    // Only methods that can be charged again later are offered.
    expect(session.allowed_payment_method_types).toEqual(["card", "link"]);
  });

  it("charges the saved card for the rest after the visit, once", async () => {
    await enablePayments();
    const { a } = await book();
    await payDeposit(a.id);
    await moveToPast(a.id);
    const r = await complete(a.id, cleaner, 20000);
    expect(r.ok).toBe(true);
    expect("message" in r ? r.message : r.error).toMatch(/Charged \$150/);
    expect(stripe.state.intents).toHaveLength(1);
    expect(stripe.state.intents[0]).toMatchObject({ amount: 15000, off_session: true });
    const [s] = await db()<{ deposit_status: string; payment_status: string }[]>`select deposit_status, payment_status from appointments where id = ${a.id}`;
    expect(s).toEqual({ deposit_status: "applied", payment_status: "paid" });
    // Editing the completed job doesn't charge again.
    await complete(a.id, cleaner, 20000);
    expect(stripe.state.intents).toHaveLength(1);
  });

  it("flags a declined card and leaves the visit unpaid", async () => {
    await enablePayments();
    const { a } = await book();
    await payDeposit(a.id);
    await moveToPast(a.id);
    stripe.state.decline = true;
    const r = await complete(a.id, cleaner, 20000);
    expect(r.ok).toBe(true);
    expect("message" in r ? r.message : r.error).toMatch(/Card charge failed/);
    const [s] = await db()<{ payment_status: string; needs_attention: string }[]>`select payment_status, needs_attention from appointments where id = ${a.id}`;
    expect(s.payment_status).toBe("partial");
    expect(s.needs_attention).toMatch(/Card charge failed/);
  });

  it("refunds the deposit when cancelled in time, and keeps it when late", async () => {
    await enablePayments();
    const early = await book(8);
    await payDeposit(early.a.id);
    const r1 = await cancelAppointment(early.a.id, OWNER, "Plans changed", false);
    expect("message" in r1 ? r1.message : r1.error).toMatch(/deposit was refunded/i);
    expect(stripe.state.refunds).toEqual([expect.objectContaining({ amount: 5000 })]);
    const [e] = await db()<{ deposit_status: string }[]>`select deposit_status from appointments where id = ${early.a.id}`;
    expect(e.deposit_status).toBe("refunded");

    const late = await book(9, "riley@example.test");
    await payDeposit(late.a.id);
    const r2 = await cancelAppointment(late.a.id, OWNER, "Last minute", false, false, "keep");
    expect("message" in r2 ? r2.message : r2.error).toMatch(/deposit was kept/i);
    expect(stripe.state.refunds).toHaveLength(1);
  });

  it("charges the late fee minus the deposit, only once", async () => {
    await enablePayments();
    const { a } = await book();
    await payDeposit(a.id);
    await cancelAppointment(a.id, OWNER, "Lockout", false, false, "keep");
    const fee = Math.round(a.agreed_price_cents * 0.5);
    const r = await chargeLateFee(a.id, OWNER);
    expect(r.ok).toBe(true);
    const expected = Math.max(0, fee - 5000);
    if (expected > 0) expect(stripe.state.intents.at(-1)).toMatchObject({ amount: expected });
    const again = await chargeLateFee(a.id, OWNER);
    if (expected > 0) expect(again.ok).toBe(false);
  });

  it("saves a Stripe Link payment method too", async () => {
    await enablePayments();
    const { a } = await book();
    const real = stripe.client.checkout.sessions.retrieve;
    (stripe.client.checkout.sessions as unknown as { retrieve: unknown }).retrieve = async (sid: string) => {
      const s = (await (real as unknown as (id: string) => Promise<Record<string, unknown>>)(sid));
      return { ...s, payment_intent: { ...(s.payment_intent as object), payment_method: { id: "pm_link", type: "link" } } };
    };
    await payDeposit(a.id);
    const [c] = await db()<{ card_on_file: { brand: string; payment_method: string }; autopay: boolean }[]>`select card_on_file, autopay from customers where id = ${a.customer_id}`;
    expect(c.card_on_file).toMatchObject({ brand: "link", payment_method: "pm_link" });
    expect(c.autopay).toBe(true);
  });

  it("tracks refunds, including ones made in the Stripe dashboard", async () => {
    await enablePayments();
    const { a } = await book();
    await payDeposit(a.id);
    const [p] = await db()<{ id: string; stripe_payment_intent_id: string }[]>`select id, stripe_payment_intent_id from payments where appointment_id = ${a.id}`;
    const part = await refundPayment(p.id, 2000, OWNER, "Goodwill");
    expect(part.ok).toBe(true);
    expect((await refundPayment(p.id, 4000, OWNER, "Too much")).ok).toBe(false);
    await handleStripeEvent(event("charge.refunded", { payment_intent: p.stripe_payment_intent_id, amount_refunded: 5000 }));
    const [after] = await db()<{ refunded_cents: number }[]>`select refunded_cents from payments where id = ${p.id}`;
    expect(after.refunded_cents).toBe(5000);
    const [s] = await db()<{ payment_status: string }[]>`select payment_status from appointments where id = ${a.id}`;
    expect(s.payment_status).toBe("unpaid");
  });
});
