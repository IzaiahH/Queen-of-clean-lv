"use client";

import { useState } from "react";
import { chargeNowAction, lateFeeAction, paymentLinkAction, refundAction } from "@/app/admin/actions/payments";
import { ConfirmButton } from "@/components/ui/ConfirmButton";
import { Dialog } from "@/components/ui/Dialog";
import { useAction } from "@/components/ui/useAction";
import { centsToInput, formatCents, parseMoneyToCents } from "@/lib/money";
import type { AppointmentPayments as Data } from "@/lib/server/payments";

const DEPOSIT_LABEL: Record<string, string> = {
  none: "", requested: "Deposit requested, not paid yet", paid: "Deposit paid", refunded: "Deposit refunded",
  forfeited: "Deposit kept (late cancellation / lockout)", applied: "Deposit applied to the bill",
};
const KIND_LABEL: Record<string, string> = { payment: "Payment", deposit: "Deposit", cancellation_fee: "Late / lockout fee" };

export function AppointmentPayments({ appointmentId, data, canEdit, tz }: { appointmentId: string; data: Data; canEdit: boolean; tz: string }) {
  const { run, pending } = useAction();
  const [link, setLink] = useState<string | null>(null);
  const [refund, setRefund] = useState<Data["payments"][number] | null>(null);
  const cancelled = ["cancelled", "no_show"].includes(data.status);
  const date = (iso: string) => new Date(iso).toLocaleDateString("en-US", { timeZone: tz, month: "short", day: "numeric" });

  return (
    <section className="card p-5">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-2xl font-semibold">Payments</h2>
        <p className="text-sm text-muted">{data.card ? `${data.card.label}${data.card.exp ? ` (exp ${data.card.exp})` : ""}${data.autopay ? ", charged automatically" : ", not charged automatically"}` : "No saved card"}</p>
      </div>
      <dl className="mt-3 grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 text-sm">
        <dt className="text-muted">{data.status === "completed" ? "Job total" : "Agreed price"}</dt><dd className="text-right">{formatCents(data.due_cents)}</dd>
        <dt className="text-muted">Paid (after refunds)</dt><dd className="text-right">{formatCents(data.paid_cents)}</dd>
        {!cancelled && <><dt className="font-semibold">Still owed</dt><dd className="text-right font-semibold">{formatCents(data.owed_cents)}</dd></>}
      </dl>
      {DEPOSIT_LABEL[data.deposit_status] && <p className="mt-2 text-sm">{DEPOSIT_LABEL[data.deposit_status]}</p>}

      {data.payments.length > 0 && (
        <ul className="mt-3 divide-y divide-line text-sm">
          {data.payments.map((p) => (
            <li key={p.id} className="flex items-center justify-between gap-2 py-2">
              <span>
                <span className="font-semibold">{formatCents(p.amount_cents)}</span> · {KIND_LABEL[p.kind] ?? p.kind} · {p.online ? "card (online)" : p.method}
                <span className="block text-xs text-muted">{date(p.received_at)}{p.refunded_cents > 0 ? ` · ${formatCents(p.refunded_cents)} refunded` : ""}</span>
              </span>
              {canEdit && p.online && p.refunded_cents < p.amount_cents && <button type="button" className="btn btn-ghost btn-sm" onClick={() => setRefund(p)}>Refund</button>}
            </li>
          ))}
        </ul>
      )}

      {canEdit && data.enabled && (
        <div className="mt-4 flex flex-wrap gap-2">
          {data.status === "completed" && data.owed_cents > 0 && data.card && (
            <ConfirmButton label={`Charge ${formatCents(data.owed_cents)}`} className="btn btn-dark btn-sm" title="Charge the saved card?" body={`${data.card.label} will be charged ${formatCents(data.owed_cents)} now. Stripe emails the customer a receipt.`} confirmLabel="Charge card" onConfirm={() => run(() => chargeNowAction(appointmentId))} />
          )}
          {data.owed_cents > 0 && !cancelled && (
            <>
              <button type="button" className="btn btn-outline btn-sm" disabled={pending || !data.has_email} onClick={() => run(() => paymentLinkAction(appointmentId, true), { onSuccess: (r) => setLink((r.data as { url?: string })?.url ?? null) })}>Email payment link</button>
              <button type="button" className="btn btn-ghost btn-sm" disabled={pending} onClick={() => run(() => paymentLinkAction(appointmentId, false), { onSuccess: (r) => setLink((r.data as { url?: string })?.url ?? null) })}>Copy payment link</button>
            </>
          )}
          {cancelled && data.late_fee && data.late_fee.fee > 0 && (
            <ConfirmButton
              label={`Charge late / lockout fee (${data.late_fee_percent}%)`}
              className="btn btn-outline btn-sm"
              title="Charge the late cancellation / lockout fee?"
              body={
                <>
                  <p>The fee is {formatCents(data.late_fee.fee)} ({data.late_fee_percent}% of the visit).</p>
                  {data.late_fee.covered_by_deposit > 0 && <p className="mt-1">The deposit covers {formatCents(data.late_fee.covered_by_deposit)} of it.</p>}
                  <p className="mt-1">{data.late_fee.to_charge > 0 ? (data.card ? `${data.card.label} will be charged ${formatCents(data.late_fee.to_charge)}.` : `There's no saved card, so ${formatCents(data.late_fee.to_charge)} can't be charged automatically.`) : "Nothing more will be charged."}</p>
                </>
              }
              confirmLabel="Charge fee"
              onConfirm={() => run(() => lateFeeAction(appointmentId))}
            />
          )}
        </div>
      )}
      {canEdit && !data.enabled && <p className="mt-3 text-xs text-muted">Online card payments are off. Turn them on in Settings → Payments.</p>}
      {link && (
        <div className="mt-3">
          <label className="field-label" htmlFor="pay-link">Payment link</label>
          <input id="pay-link" className="input" readOnly value={link} onFocus={(e) => e.currentTarget.select()} />
          <button type="button" className="btn btn-ghost btn-sm mt-1" onClick={() => navigator.clipboard?.writeText(link)}>Copy</button>
        </div>
      )}
      {refund && <RefundDialog p={refund} onClose={() => setRefund(null)} pending={pending} onSave={(cents, reason) => run(() => refundAction(refund.id, cents, reason), { onSuccess: () => setRefund(null) })} />}
    </section>
  );
}

function RefundDialog({ p, onClose, onSave, pending }: { p: Data["payments"][number]; onClose: () => void; onSave: (cents: number, reason: string) => void; pending: boolean }) {
  const left = p.amount_cents - p.refunded_cents;
  const [amount, setAmount] = useState(centsToInput(left));
  const [reason, setReason] = useState("");
  const cents = parseMoneyToCents(amount);
  const bad = cents === null || cents <= 0 || cents > left;
  return (
    <Dialog open onClose={onClose} title="Refund to card">
      <div className="space-y-3 text-sm">
        <label className="block"><span className="field-label">Amount (up to {formatCents(left)})</span><input className="input" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} /></label>
        <label className="block"><span className="field-label">Reason (for your records)</span><input className="input" maxLength={200} value={reason} onChange={(e) => setReason(e.target.value)} /></label>
        <p className="text-xs text-muted">Refunds go back to the customer&apos;s card and take 5–10 days. This can&apos;t be undone.</p>
        <div className="flex gap-2">
          <button type="button" className="btn btn-dark" disabled={pending || bad} onClick={() => cents && onSave(cents, reason)}>Refund {cents && !bad ? formatCents(cents) : ""}</button>
          <button type="button" className="btn btn-ghost" onClick={onClose}>Close</button>
        </div>
      </div>
    </Dialog>
  );
}
