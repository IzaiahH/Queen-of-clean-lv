import { z } from "zod";
import { errorResponse, json, readJson } from "@/lib/server/http";
import { sendPrivateEmail } from "@/lib/server/email";
import { codeMatches, currentCode, grantLinkAccess, linkContact, linkTokenHash, maskEmail } from "@/lib/server/link-verify";
import { clientIpHash, rateLimit } from "@/lib/server/security";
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
      if (!(await rateLimit(`lvsend:${tokenHash}`, 3, 900)) || !(await rateLimit(`lvsend-ip:${ip}`, 10, 3600)))
        return json({ error: "A code was sent recently. Please check your email (and spam folder), or wait a few minutes." }, 429);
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

    if (!(await rateLimit(`lvcheck:${tokenHash}`, 8, 900)) || !(await rateLimit(`lvcheck-ip:${ip}`, 20, 3600)))
      return json({ error: "Too many tries. Please wait 15 minutes and request a new code." }, 429);
    if (!codeMatches(b.kind, tokenHash, contact.email, b.code)) return json({ error: "That code isn't right, or it has expired." }, 400);
    await grantLinkAccess(b.kind, tokenHash);
    return json({ ok: true });
  } catch (e) {
    return errorResponse(e);
  }
}
