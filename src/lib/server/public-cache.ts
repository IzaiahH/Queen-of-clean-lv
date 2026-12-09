import "server-only";
import { cache } from "react";
import { unstable_cache } from "next/cache";
import { getPublishedPricing, listAddons, listServices, type PricingVersion } from "@/lib/server/catalog";
import { loadSettings } from "@/lib/server/settings";

/**
 * Data the public pages show (business settings, services, add-ons, published prices) changes only
 * when staff edit it, but every page view used to read it from the database. A burst of visitors
 * (or a search-engine crawler) then opened more connections than Supabase allows (15 in session
 * mode) and pages failed. These loaders keep a shared copy for up to five minutes instead; any
 * successful admin action clears it at once (see guard.ts), so edits still show immediately.
 */
export const PUBLIC_DATA_TAG = "public-site-data";
const opts = { tags: [PUBLIC_DATA_TAG], revalidate: 300 };

// Bump the "-vN" key whenever the settings shape changes, so an older cached copy is never served.
const settingsCached = unstable_cache(() => loadSettings(), ["public-settings-v2"], opts);
const servicesCached = unstable_cache(() => listServices(undefined, true), ["public-services-v1"], opts);
const addonsCached = unstable_cache(() => listAddons(undefined, true), ["public-addons-v1"], opts);
const pricingCached = unstable_cache(async () => {
  const p = await getPublishedPricing();
  // The cache stores JSON, so dates travel as strings and are turned back into Dates below.
  return { ...p, published_at: p.published_at?.toISOString() ?? null, created_at: p.created_at.toISOString() };
}, ["public-pricing-v1"], opts);

export const getPublicSettings = cache(() => settingsCached());
export const getPublicServices = cache(() => servicesCached());
export const getPublicAddons = cache(() => addonsCached());
export const getPublicPricing = cache(async (): Promise<PricingVersion> => {
  const p = await pricingCached();
  return { ...p, published_at: p.published_at ? new Date(p.published_at) : null, created_at: new Date(p.created_at) };
});
