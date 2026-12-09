"use server";

import { z } from "zod";
import {
  balanceLink, cardSetupLink, chargeLateFee, chargeOwedNow, emailCardLink, emailPaymentLink, refundPayment, removeCard, setAutopay,
} from "@/lib/server/payments";
import { guard, type Res } from "./guard";

const uuid = z.string().uuid();
const fromCharge = (r: { ok: boolean; message?: string; error?: string }): Res => ({ ok: r.ok, message: r.message, error: r.error });

export async function chargeNowAction(appointmentId: string) {
  return guard("finance.edit", async (_u, actor) => fromCharge(await chargeOwedNow(uuid.parse(appointmentId), actor)));
}

export async function lateFeeAction(appointmentId: string) {
  return guard("finance.edit", async (_u, actor) => fromCharge(await chargeLateFee(uuid.parse(appointmentId), actor)));
}

export async function refundAction(paymentId: string, amountCents: number, reason: string) {
  return guard("finance.edit", async (_u, actor) =>
    fromCharge(await refundPayment(uuid.parse(paymentId), z.number().int().min(1).parse(amountCents), actor, z.string().max(200).parse(reason))));
}

export async function paymentLinkAction(appointmentId: string, email: boolean) {
  return guard("finance.edit", async (_u, actor) => {
    const id = uuid.parse(appointmentId);
    const r = await balanceLink(id, actor);
    if (!r.ok) return { ok: false, error: r.error };
    if (!email) return { ok: true, message: "Payment link created.", data: { url: r.url } };
    const sent = await emailPaymentLink(id, r.url, r.amount_cents);
    return { ok: true, message: sent.status === "sent" ? "Payment link emailed to the customer." : "Link created, but it couldn't be emailed. Copy it below.", data: { url: r.url } };
  });
}

export async function cardLinkAction(customerId: string, email: boolean) {
  return guard("finance.edit", async (_u, actor) => {
    const id = uuid.parse(customerId);
    const r = await cardSetupLink(id, actor);
    if (!r.ok) return { ok: false, error: r.error };
    if (!email) return { ok: true, message: "Card link created.", data: { url: r.url } };
    const sent = await emailCardLink(id, r.url);
    return { ok: true, message: sent.status === "sent" ? "Card link emailed to the customer." : "Link created, but it couldn't be emailed. Copy it below.", data: { url: r.url } };
  });
}

export async function autopayAction(customerId: string, on: boolean) {
  return guard("finance.edit", async (_u, actor) => fromCharge(await setAutopay(uuid.parse(customerId), z.boolean().parse(on), actor)));
}

export async function removeCardAction(customerId: string) {
  return guard("finance.edit", async (_u, actor) => fromCharge(await removeCard(uuid.parse(customerId), actor)));
}
