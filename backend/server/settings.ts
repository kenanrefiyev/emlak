import "server-only";
import { db } from "@/server/db";
import { LISTING_TTL_DAYS, ROOMMATE_TTL_DAYS } from "@/lib/domain";

/** Admin-editable platform settings with safe defaults. */
export const SETTING_DEFAULTS = {
  listingTtlDays: LISTING_TTL_DAYS,
  roommateTtlDays: ROOMMATE_TTL_DAYS,
  /** Active (pending + published) listings for students and owners. */
  userListingLimit: 5,
  /** Active listings for agents without an active package. */
  agentFreeListingLimit: 3,
  /** Days a featured slot lasts once an agent applies it. */
  featuredDays: 7,
  // ── monetization (see server/billing) ──
  /** Listings every account may publish free of charge (lifetime, per account). */
  freeListingLimit: 2,
  /** Publication fee per listing beyond the free allowance, in AZN. */
  agentListingFeeAzn: 10,
  ownerListingFeeAzn: 15,
  /** Whether owners and realtors can buy VIP promotion. */
  vipEnabled: true,
  vipPriceAzn: 10,
  /** Days one VIP purchase lasts. */
  vipDays: 7,
  /** Shown on the payment page while no online provider is connected (bank / card details, reference rules). */
  paymentInstructions: "",
  /** Public support address (footer, contact page). Empty = hidden. */
  contactEmail: process.env.CONTACT_EMAIL ?? "",
};

export type Settings = typeof SETTING_DEFAULTS;
export type SettingKey = keyof Settings;

export async function getSettings(): Promise<Settings> {
  const rows = await db.systemSetting.findMany();
  const out: Settings = { ...SETTING_DEFAULTS };
  for (const row of rows) {
    if (!(row.key in SETTING_DEFAULTS)) continue;
    const key = row.key as SettingKey;
    const def = SETTING_DEFAULTS[key];
    if (typeof def === typeof row.value) (out as Record<string, unknown>)[key] = row.value;
  }
  return out;
}

export async function setSetting<K extends SettingKey>(key: K, value: Settings[K]) {
  await db.systemSetting.upsert({ where: { key }, create: { key, value }, update: { value } });
}
