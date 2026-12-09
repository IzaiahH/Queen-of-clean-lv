import { z } from "zod";
import { errorResponse, json, readJson } from "@/lib/server/http";
import { sendPrivateEmail } from "@/lib/server/email";
import { codeMatches, currentCode, grantLinkAccess, linkContact, linkTokenHash, maskEmail } from "@/lib/server/link-verify";
import { clientIpHash, sha256, withinLimits } from "@/lib/server/security";
import { loadSettings } from "@/lib/server/settings";

const body = z.discriminatedUnion("action", [
  z.object({ action: z.literal("send"), kind: z.enum(["quote", "appointment"]), token: z.string() }),
  z.object({ action: z.literal("verify"), kind: z.enum(["quote", "appointment"]), token: z.string(), code: z.string().max(20) }),
]);

/** Emails a 6-digit code for a quote or appointment link, and checks it. See lib/server/link-verify.ts. */
export async function POST(req: Request) {
  try {
    const parsed = body.safeParse(await readJson(req).catch(() => null));
    if (!parsed.success) return json({ error: "Invalid request" }, 422);
    const b = parsed.data;
    const tokenHash = linkTokenHash(b.token);
    if (!tokenHash) return json({ error: "This link isn't valid." }, 404);
    const ip = await clientIpHash();
    const contact = await linkContact(b.kind, tokenHash);
    if (!contact) return json({ error: "This link isn't valid." }, 404);
    const { business } = await loadSettings();
    const callUs = business.phone ? ` Please call us at ${business.phone}.` : " Please contact us.";
    if (!contact.email) return json({ error: `There's no email on file for this ${b.kind === "quote" ? "quote" : "appointment"}.${callUs}` }, 409);

    if (b.action === "send") {
      // Anti-spam: one code a minute per link, a few per hour and day per link, per inbox and per
      // connection. A customer only ever needs one or two; anything more is someone pressing the button.
      const inbox = sha256(contact.email.toLowerCase());
      if (!(await withinLimits([
        [`lvsend-gap:${tokenHash}`, 1, 60],
        [`lvsend-h:${tokenHash}`, 3, 3600],
        [`lvsend-d:${tokenHash}`, 5, 86400],
        [`lvsend-inbox:${inbox}`, 6, 86400],
        [`lvsend-ip-h:${ip}`, 5, 3600],
        [`lvsend-ip-d:${ip}`, 15, 86400],
      ])))
        return json({ error: "A code was sent recently. Please check your email (and spam folder) before asking for another.", retry_after: 60 }, 429);
      const code = currentCode(b.kind, tokenHash, contact.email);
      const r = await sendPrivateEmail(
        contact.email,
        `Your ${business.name} code: ${code}`,
        `Your confirmation code is ${code}\n\nEnter it on the page you have open. It expires in about 15 minutes.\n\nIf you didn't ask for this, you can ignore this email — nothing changes without the code.`,
        { customer_id: contact.customer_id, quote_id: b.kind === "quote" ? contact.id : null, appointment_id: b.kind === "appointment" ? contact.id : null },
        "link_code",
      );
      if (r.status !== "sent") return json({ error: `We couldn't send the code right now.${callUs}` }, 502);
      return json({ ok: true, sent_to: maskEmail(contact.email) });
    }

    // Guessing: 5 tries per 15 minutes and 10 a day per link, so a 6-digit code can't be brute-forced.
    if (!(await withinLimits([
      [`lvcheck:${tokenHash}`, 5, 900],
      [`lvcheck-d:${tokenHash}`, 10, 86400],
      [`lvcheck-ip:${ip}`, 15, 3600],
    ])))
      return json({ error: "Too many tries. For your security this link is paused — please wait a while or contact us." }, 429);
    if (!codeMatches(b.kind, tokenHash, contact.email, b.code)) return json({ error: "That code isn't right, or it has expired." }, 400);
    await grantLinkAccess(b.kind, tokenHash);
    return json({ ok: true });
  } catch (e) {
    return errorResponse(e);
  }
}
