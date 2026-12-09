import { getPublicSettings } from "@/lib/server/public-cache";
import { LegalPage } from "@/components/public/LegalPage";
import { paymentTermsText } from "@/lib/payment-terms";

export const dynamic = "force-dynamic";
export const metadata = { title: "Terms of service" };

export default async function Page() {
  const s = await getPublicSettings();
  return (
    <LegalPage
      title="Terms of service"
      draft={!s.policies.policies_reviewed}
      body={s.policies.terms_of_service}
      sections={[
        { title: "Cancellations", body: s.policies.cancellation_policy },
        { title: "Rescheduling", body: s.policies.reschedule_policy },
        ...(s.payments?.enabled
          ? [{ title: "Payments", body: paymentTermsText({ deposit_cents: s.payments.deposit_cents, late_fee_percent: s.payments.late_fee_percent, notice_hours: s.policies.cancellation_notice_hours, business: s.business.name }) }]
          : []),
      ]}
    />
  );
}
