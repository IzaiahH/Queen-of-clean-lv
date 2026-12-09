import type { Metadata } from "next";
import Link from "next/link";

export const metadata: Metadata = { title: "Payment", robots: { index: false } };

export default async function PayDone({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const q = await searchParams;
  const cancelled = q.paid === "cancelled" || q.card === "cancelled";
  const card = q.card === "saved";
  return (
    <main className="mx-auto max-w-xl px-5 py-20 text-center">
      <h1 className="font-display text-3xl">{cancelled ? "Nothing was charged" : card ? "Your card is saved" : "Thank you, payment received"}</h1>
      <p className="mt-4 text-[var(--color-muted,#555)]">
        {cancelled
          ? "You left the payment page before finishing. You can use the same link again whenever you're ready."
          : card
            ? "We'll charge it after each cleaning at the agreed price. A receipt is emailed every time."
            : "A receipt is on its way to your email."}
      </p>
      <Link href="/" className="btn btn-dark mt-8 inline-flex">Back to home</Link>
    </main>
  );
}
