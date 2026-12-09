import { handleStripeEvent, verifyWebhook } from "@/lib/server/payments";

export const dynamic = "force-dynamic";

/** Stripe calls this after checkouts and refunds. The signature proves it came from Stripe. */
export async function POST(req: Request) {
  const raw = await req.text();
  let event;
  try {
    event = verifyWebhook(raw, req.headers.get("stripe-signature"));
  } catch (e) {
    console.warn("[stripe] rejected webhook:", (e as Error).message);
    return Response.json({ error: "Invalid signature" }, { status: 400 });
  }
  try {
    const result = await handleStripeEvent(event);
    return Response.json({ received: true, result });
  } catch (e) {
    console.error("[stripe] webhook failed", event.type, e);
    return Response.json({ error: "Webhook handler failed" }, { status: 500 });
  }
}
