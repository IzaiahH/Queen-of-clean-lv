"use client";

import { useEffect, useState } from "react";
import { Loader2, ShieldCheck } from "lucide-react";

/**
 * Shown before a customer can act on a quote or appointment link. Emails a 6-digit code to the
 * address on file; a correct code unlocks the actions in this browser for two hours.
 */
export function VerifyGate({ kind, token, maskedEmail, onVerified }: { kind: "quote" | "appointment"; token: string; maskedEmail: string | null; onVerified: () => void }) {
  const [stage, setStage] = useState<"start" | "code">("start");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [wait, setWait] = useState(0);
  useEffect(() => {
    if (wait <= 0) return;
    const t = setTimeout(() => setWait((w) => w - 1), 1000);
    return () => clearTimeout(t);
  }, [wait]);

  async function call(payload: object) {
    const res = await fetch("/api/link-verify", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ kind, token, ...payload }) });
    return { res, data: await res.json().catch(() => ({})) };
  }

  async function send() {
    setBusy(true);
    setError("");
    const { res, data } = await call({ action: "send" });
    setBusy(false);
    if (!res.ok) {
      if (data.retry_after) setWait(data.retry_after);
      return setError(data.error ?? "Something went wrong.");
    }
    setWait(60);
    setCode("");
    setSentTo(data.sent_to ?? maskedEmail);
    setStage("code");
  }

  async function verify(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    const { res, data } = await call({ action: "verify", code });
    setBusy(false);
    if (!res.ok) return setError(data.error ?? "Something went wrong.");
    onVerified();
  }

  const what = kind === "quote" ? "accept this quote or choose a time" : "change or cancel this appointment";
  return (
    <div className="card p-5">
      <p className="flex items-center gap-2 text-lg font-semibold"><ShieldCheck className="size-5 text-gold-dark" aria-hidden /> Confirm it&apos;s you</p>
      {stage === "start" ? (
        <>
          <p className="mt-1 text-sm text-muted">
            To {what}, we&apos;ll email a 6-digit code{maskedEmail ? <> to <strong className="text-charcoal">{maskedEmail}</strong></> : null}. This keeps anyone else with the link from making changes.
          </p>
          {error && <p className="field-error mt-3" role="alert">{error}</p>}
          <button type="button" className="btn btn-dark mt-4 w-full sm:w-auto" onClick={send} disabled={busy}>
            {busy ? <Loader2 className="size-4 animate-spin" aria-hidden /> : null} Email me a code
          </button>
        </>
      ) : (
        <form onSubmit={verify} className="mt-2">
          <label htmlFor="link-code" className="text-sm text-muted">Enter the code we sent{sentTo ? ` to ${sentTo}` : ""}.</label>
          <input id="link-code" className="input mt-2 max-w-[12rem] text-center font-mono text-xl tracking-[0.3em]" inputMode="numeric" autoComplete="one-time-code"
            maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} aria-invalid={Boolean(error)} autoFocus />
          {error && <p className="field-error mt-2" role="alert">{error}</p>}
          <div className="mt-4 flex flex-wrap items-center gap-3">
            <button type="submit" className="btn btn-primary" disabled={busy || code.length !== 6}>{busy ? <Loader2 className="size-4 animate-spin" aria-hidden /> : null} Confirm</button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={send} disabled={busy || wait > 0}>{wait > 0 ? `Send a new code in ${wait}s` : "Send a new code"}</button>
          </div>
        </form>
      )}
    </div>
  );
}
