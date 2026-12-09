import { db } from "@/lib/db";
import { linkTokenHash } from "@/lib/server/link-verify";
import { depositCheckoutUrl } from "@/lib/server/payments";
import { clientIpHash, withinLimits } from "@/lib/server/security";

export const dynamic = "force-dynamic";

/** Sends the customer to Stripe to pay the deposit for the appointment behind a manage link. */
export async function GET(req: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const back = (q: string) => Response.redirect(new URL(`/manage/${encodeURIComponent(token)}?${q}`, req.url), 303);
  const hash = linkTokenHash(token);
  if (!hash) return new Response("This link isn't valid.", { status: 404 });
  const ip = await clientIpHash();
  if (!(await withinLimits([[`deposit:${ip}`, 10, 3600], [`deposit-link:${hash}`, 10, 3600]]))) {
    return new Response("Too many attempts. Please try again in a little while.", { status: 429 });
  }
  const [a] = await db()<{ id: string }[]>`select id from appointments where manage_token_hash = ${hash}`;
  if (!a) return new Response("This link isn't valid.", { status: 404 });
  try {
    const r = await depositCheckoutUrl(a.id, `/manage/${token}`);
    if (!r.ok) return back("deposit=unavailable");
    return Response.redirect(r.url, 303);
  } catch (e) {
    console.error("[stripe] deposit checkout failed", e);
    return back("deposit=error");
  }
}
