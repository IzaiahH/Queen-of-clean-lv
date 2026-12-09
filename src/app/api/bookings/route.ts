import { submitBookingRequest } from "@/lib/server/booking";
import { errorResponse, json, readJson, tooFast } from "@/lib/server/http";
import { clientIpHash, sha256, withinLimits } from "@/lib/server/security";
import { bookingRequestSchema, zodErrors } from "@/lib/validation/booking";
import { grantLinkAccess, linkTokenHash } from "@/lib/server/link-verify";

export async function POST(req: Request) {
  try {
    const parsed = bookingRequestSchema.safeParse(await readJson(req).catch(() => null));
    if (!parsed.success) return json({ error: "Please check the highlighted fields.", fields: zodErrors(parsed.error) }, 422);
    const r = parsed.data;
    if (r.website) return json({ error: "We couldn't accept this submission. Please call or email us." }, 400);
    if (tooFast(r.started_at, 8000)) return json({ error: "That was quick! Please check your details, then press submit again." }, 400);
    const ip = await clientIpHash();
    // Anti-spam: per connection, and per email address so nobody can flood someone else's inbox with estimates.
    if (!(await withinLimits([
      [`booking:${ip}`, 5, 3600],
      [`booking-d:${ip}`, 15, 86400],
      [`booking-email:${sha256(r.contact.email.toLowerCase())}`, 4, 86400],
    ])))
      return json({ error: "Too many requests. Please call or email us and we'll help you directly." }, 429);
    const out = await submitBookingRequest(r);
    if (!out.ok) return json({ error: out.error, slot_taken: out.slot_taken ?? false, fields: out.field ? { [out.field]: out.error } : undefined }, out.slot_taken ? 409 : 422);
    // The browser that just made the request owns its links; don't ask it for a code.
    for (const [kind, url] of [["quote", out.quote_url], ["appointment", out.manage_url]] as const) {
      const h = url ? linkTokenHash(url.split("/").pop() ?? "") : null;
      if (h) await grantLinkAccess(kind, h);
    }
    return json(out, out.duplicate ? 200 : 201);
  } catch (e) {
    return errorResponse(e);
  }
}
