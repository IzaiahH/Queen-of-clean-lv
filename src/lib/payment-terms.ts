/** Plain-language card payment terms, built from the Payments settings. Used on the terms page, in the booking form and at checkout. */
export function paymentTermsText(p: { deposit_cents: number; late_fee_percent: number; notice_hours: number; business: string }) {
  const dollars = (c: number) => `$${(c / 100).toFixed(2).replace(/\.00$/, "")}`;
  const lines = [
    `Card payments are processed securely by Stripe. ${p.business} never sees or stores your full card number.`,
    p.deposit_cents > 0
      ? `New customers pay a ${dollars(p.deposit_cents)} deposit to hold their appointment. The deposit counts toward the bill. It is refunded if you cancel at least ${p.notice_hours} hours before the appointment.`
      : null,
    `When you pay online, your card is saved for future visits. After each completed cleaning, it is charged the agreed price (less any deposit), and Stripe emails you a receipt.`,
    p.late_fee_percent > 0
      ? `If you cancel with less than ${p.notice_hours} hours' notice, or our team can't get into the home at the scheduled time (a lockout), we may charge up to ${p.late_fee_percent}% of the visit price. Any deposit counts toward this fee.`
      : null,
    `You can ask us to remove your saved card at any time. Questions about a charge? Contact us and we'll sort it out.`,
  ];
  return lines.filter(Boolean).join("\n\n");
}
