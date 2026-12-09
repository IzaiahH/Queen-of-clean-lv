import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";
import { cookies } from "next/headers";
import { db } from "@/lib/db";
import { sha256 } from "./security";

/**
 * Quote and appointment links are emailed to the customer, but links get forwarded, screenshotted
 * and shared. Viewing is fine; *acting* on one (accepting a quote, booking a time, asking to cancel
 * or reschedule) first needs a 6-digit code sent to the email address on file. A correct code sets
 * a short-lived, httpOnly cookie for that one link in that browser.
 *
 * Codes are not stored: each is an HMAC of the link, the email and a 10-minute window, so a code is
 * valid for 10–20 minutes. Guessing is limited by rate limits in the API route.
 */
export type LinkKind = "quote" | "appointment";

const WINDOW_MS = 10 * 60 * 1000;
const TICKET_SECONDS = 2 * 60 * 60;

function secret() {
  const s = process.env.SESSION_SECRET;
  if (!s || s.length < 16) throw new Error("SESSION_SECRET must be set (16+ characters).");
  return s;
}
const mac = (data: string) => createHmac("sha256", secret()).update(data).digest();

export function linkTokenHash(token: string): string | null {
  return /^[A-Za-z0-9_-]{20,100}$/.test(token) ? sha256(token) : null;
}

function codeAt(kind: LinkKind, tokenHash: string, email: string, window: number) {
  const n = mac(`link-code|${kind}|${tokenHash}|${email.toLowerCase()}|${window}`).readUInt32BE(0) % 1_000_000;
  return String(n).padStart(6, "0");
}

export function currentCode(kind: LinkKind, tokenHash: string, email: string, now = Date.now()) {
  return codeAt(kind, tokenHash, email, Math.floor(now / WINDOW_MS));
}

export function codeMatches(kind: LinkKind, tokenHash: string, email: string, input: string, now = Date.now()) {
  const clean = input.replace(/\D/g, "");
  if (clean.length !== 6) return false;
  const w = Math.floor(now / WINDOW_MS);
  return [w, w - 1].some((win) => timingSafeEqual(Buffer.from(codeAt(kind, tokenHash, email, win)), Buffer.from(clean)));
}

const cookieName = (kind: LinkKind, tokenHash: string) => `qoc_lv_${kind === "quote" ? "q" : "a"}_${tokenHash.slice(0, 16)}`;
const ticketSig = (kind: LinkKind, tokenHash: string, exp: number) => mac(`link-ticket|${kind}|${tokenHash}|${exp}`).toString("base64url");

export async function grantLinkAccess(kind: LinkKind, tokenHash: string) {
  const exp = Math.floor(Date.now() / 1000) + TICKET_SECONDS;
  (await cookies()).set(cookieName(kind, tokenHash), `${exp}.${ticketSig(kind, tokenHash, exp)}`, {
    httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax", path: "/", maxAge: TICKET_SECONDS,
  });
}

export async function hasLinkAccess(kind: LinkKind, tokenHash: string): Promise<boolean> {
  const raw = (await cookies()).get(cookieName(kind, tokenHash))?.value ?? "";
  const [expStr, sig] = raw.split(".");
  const exp = Number(expStr);
  if (!sig || !Number.isFinite(exp) || exp < Date.now() / 1000) return false;
  const want = Buffer.from(ticketSig(kind, tokenHash, exp));
  const got = Buffer.from(sig);
  return want.length === got.length && timingSafeEqual(want, got);
}

/** The email address a link belongs to (the customer on the quote or appointment). */
export async function linkContact(kind: LinkKind, tokenHash: string) {
  const [row] =
    kind === "quote"
      ? await db()<{ id: string; customer_id: string | null; email: string | null }[]>`
          select q.id, q.customer_id, c.email from quotes q left join customers c on c.id = q.customer_id where q.public_token_hash = ${tokenHash}`
      : await db()<{ id: string; customer_id: string | null; email: string | null }[]>`
          select a.id, a.customer_id, c.email from appointments a join customers c on c.id = a.customer_id where a.manage_token_hash = ${tokenHash}`;
  return row ?? null;
}

/** "jo•••@gmail.com" — enough for the customer to recognise, not enough to learn the address. */
export function maskEmail(email: string | null | undefined) {
  if (!email || !email.includes("@")) return null;
  const [user, domain] = email.split("@");
  return `${user.slice(0, Math.min(2, user.length))}•••@${domain}`;
}

/** For server pages: whether this browser may act on the link, and where a code would go. */
export async function linkAccessState(kind: LinkKind, token: string) {
  const tokenHash = linkTokenHash(token);
  if (!tokenHash) return { verified: false, maskedEmail: null };
  const [verified, contact] = await Promise.all([hasLinkAccess(kind, tokenHash), linkContact(kind, tokenHash)]);
  return { verified, maskedEmail: maskEmail(contact?.email) };
}
