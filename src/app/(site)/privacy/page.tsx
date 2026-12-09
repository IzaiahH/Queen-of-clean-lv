import { getPublicSettings } from "@/lib/server/public-cache";
import { LegalPage } from "@/components/public/LegalPage";

export const dynamic = "force-dynamic";
export const metadata = { title: "Privacy policy" };

export default async function Page() {
  const s = await getPublicSettings();
  return <LegalPage title="Privacy policy" draft={!s.policies.policies_reviewed} body={s.policies.privacy_policy} />;
}
