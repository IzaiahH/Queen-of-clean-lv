"use client";

import { useState } from "react";
import { autopayAction, cardLinkAction, removeCardAction } from "@/app/admin/actions/payments";
import { ConfirmButton } from "@/components/ui/ConfirmButton";
import { useAction } from "@/components/ui/useAction";
import type { CustomerCardInfo } from "@/lib/server/payments";

/** Saved card, automatic charging, and "send a link to save a card". */
export function CustomerCard({ customerId, card, canEdit, hasEmail }: { customerId: string; card: CustomerCardInfo; canEdit: boolean; hasEmail: boolean }) {
  const { run, pending } = useAction();
  const [link, setLink] = useState<string | null>(null);
  const grab = (r: { data?: unknown }) => setLink((r.data as { url?: string })?.url ?? null);
  return (
    <div className="mt-3 rounded-[var(--radius-control)] border border-line p-3 text-sm">
      {card.label ? (
        <>
          <p><span className="font-semibold">{card.label}</span> {card.exp && <span className="text-muted">exp {card.exp}</span>}</p>
          <p className="text-xs text-muted">
            {card.autopay ? "Charged automatically after each completed visit." : "Saved, but not charged automatically."}
            {card.terms_accepted_at ? ` Agreed to the card terms on ${new Date(card.terms_accepted_at).toLocaleDateString("en-US")}.` : ""}
          </p>
          {canEdit && (
            <div className="mt-2 flex flex-wrap gap-2">
              <button type="button" className="btn btn-outline btn-sm" disabled={pending} onClick={() => run(() => autopayAction(customerId, !card.autopay))}>{card.autopay ? "Stop automatic charging" : "Charge automatically"}</button>
              <ConfirmButton label="Remove card" className="btn btn-ghost btn-sm text-danger" title="Remove the saved card?" body="The card is deleted from Stripe and automatic charging stops. The customer can save a new one from a card link." confirmLabel="Remove card" danger onConfirm={() => run(() => removeCardAction(customerId))} />
            </div>
          )}
        </>
      ) : (
        <p className="text-muted">No saved card.</p>
      )}
      {canEdit && card.enabled && (
        <div className="mt-2 flex flex-wrap gap-2">
          <button type="button" className="btn btn-outline btn-sm" disabled={pending || !hasEmail} onClick={() => run(() => cardLinkAction(customerId, true), { onSuccess: grab })}>{card.label ? "Email link to update card" : "Email link to save a card"}</button>
          <button type="button" className="btn btn-ghost btn-sm" disabled={pending} onClick={() => run(() => cardLinkAction(customerId, false), { onSuccess: grab })}>Copy link</button>
        </div>
      )}
      {link && <input className="input mt-2" readOnly aria-label="Card link" value={link} onFocus={(e) => e.currentTarget.select()} />}
    </div>
  );
}
