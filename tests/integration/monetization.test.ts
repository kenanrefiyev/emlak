import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import sharp from "sharp";
import { db } from "@/server/db";
import { ServiceError } from "@/server/errors";
import { addListingImage, createListing, deleteListing, moderateListing, parseListingInput, submitListing, type Actor } from "@/server/listings/service";
import { adminSetPaymentStatus, allowanceOf, cancelOwnPayment, markPaymentPaid, paymentForUser, publicationQuote, requestVip } from "@/server/billing";
import { buildListingWhere, searchListings } from "@/server/listings/queries";
import { parseListingFilters } from "@/lib/search/listing-filters";
import { SETTING_DEFAULTS, setSetting } from "@/server/settings";

const DOMAIN = "@money.yuva.test";

async function cleanup() {
  await db.user.deleteMany({ where: { email: { endsWith: DOMAIN } } });
}

async function makeUser(name: string, role: "USER" | "OWNER" | "AGENT" | "ADMIN") {
  const u = await db.user.create({
    data: { email: `${name}${DOMAIN}`, name: `${name} Test`, role, passwordHash: "disabled", profile: { create: {} }, ...(role === "AGENT" ? { agentProfile: { create: {} } } : {}) },
  });
  return { id: u.id, role: u.role } as Actor;
}

async function expectCode(p: Promise<unknown>, code: string) {
  await expect(p).rejects.toSatisfy((e: unknown) => e instanceof ServiceError && e.code === code);
}

const jpeg = () => sharp({ create: { width: 800, height: 600, channels: 3, background: "#aa7755" } }).jpeg().toBuffer();
let district: string;

function raw(over: Record<string, unknown> = {}) {
  return {
    category: "ENTIRE_APARTMENT",
    title: "Monetizasiya testi üçün işıqlı mənzil",
    description: "Təmirli, mebelli mənzil. Metroya yaxın, ətrafda market və aptek var. Test məqsədli elan mətnidir.",
    monthlyRent: "700",
    districtId: district,
    rooms: "2",
    furnishing: "FURNISHED",
    utilities: "NOT_INCLUDED",
    heating: "CENTRAL",
    availableFrom: "2026-12-01",
    minDurationMonths: "3",
    amenityIds: [],
    ...over,
  };
}

async function draft(owner: Actor, over: Record<string, unknown> = {}) {
  const { id } = await createListing(owner, parseListingInput(raw(over)));
  await addListingImage(owner, id, { buffer: await jpeg(), type: "image/jpeg" });
  return id;
}

let owner: Actor;
let agent: Actor;
let other: Actor;
let admin: Actor;

beforeAll(async () => {
  await cleanup();
  district = (await db.district.findUniqueOrThrow({ where: { slug: "yasamal" } })).id;
  owner = await makeUser("owner", "OWNER");
  agent = await makeUser("agent", "AGENT");
  other = await makeUser("other", "OWNER");
  admin = await makeUser("admin", "ADMIN");
});
beforeEach(async () => {
  // Defaults are what the product ships with; make sure no other test changed them.
  await setSetting("freeListingLimit", SETTING_DEFAULTS.freeListingLimit);
  await setSetting("agentListingFeeAzn", SETTING_DEFAULTS.agentListingFeeAzn);
  await setSetting("ownerListingFeeAzn", SETTING_DEFAULTS.ownerListingFeeAzn);
  await setSetting("vipEnabled", true);
  await setSetting("vipPriceAzn", 10);
  await setSetting("vipDays", 7);
  await setSetting("userListingLimit", 50);
  await setSetting("agentFreeListingLimit", 50);
});
afterAll(async () => {
  await cleanup();
  for (const k of ["freeListingLimit", "agentListingFeeAzn", "ownerListingFeeAzn", "vipEnabled", "vipPriceAzn", "vipDays", "userListingLimit", "agentFreeListingLimit"] as const)
    await db.systemSetting.deleteMany({ where: { key: k } });
  await db.$disconnect();
});

describe("short-term rentals", () => {
  it("stores the stay and its price, and drops monthly-only fields", async () => {
    const { id } = await createListing(owner, parseListingInput(raw({ rentalType: "SHORT_TERM", rentalDays: "3", monthlyRent: "120", utilitiesCost: "40", minDurationMonths: "6" })));
    const row = await db.listing.findUniqueOrThrow({ where: { id } });
    expect(row.rentalType).toBe("SHORT_TERM");
    expect(row.rentalDays).toBe(3);
    expect(row.monthlyRent).toBe(120);
    expect(row.utilitiesCost).toBeNull();
    expect(row.minDurationMonths).toBe(1);
    await deleteListing(owner, id);
  });

  it("requires a 1, 3 or 5 day stay and allows small stay prices", () => {
    const err = (over: Record<string, unknown>) => {
      try {
        parseListingInput(raw(over));
        return null;
      } catch (e) {
        return (e as ServiceError).fieldErrors ?? {};
      }
    };
    expect(err({ rentalType: "SHORT_TERM" })?.rentalDays).toBe("required");
    expect(err({ rentalType: "SHORT_TERM", rentalDays: "2" })?.rentalDays).toBeDefined();
    expect(err({ rentalType: "SHORT_TERM", rentalDays: "1", monthlyRent: "20" })).toBeNull();
    // A monthly lease still has the monthly minimum.
    expect(err({ monthlyRent: "20" })?.monthlyRent).toBe("min");
  });

  it("long-term listings never carry a stay length", async () => {
    const { id } = await createListing(owner, parseListingInput(raw({ rentalDays: "5" })));
    expect((await db.listing.findUniqueOrThrow({ where: { id } })).rentalDays).toBeNull();
    await deleteListing(owner, id);
  });
});

describe("free allowance and publication fees", () => {
  it("publishes two listings free, then asks an owner for 15 AZN", async () => {
    const a = await draft(owner);
    const b = await draft(owner);
    const c = await draft(owner);
    expect(await publicationQuote(owner, a)).toMatchObject({ kind: "free", remaining: 2 });
    expect(await submitListing(owner, a)).toEqual({ paymentRequired: false });
    expect(await submitListing(owner, b)).toEqual({ paymentRequired: false });
    expect(await publicationQuote(owner, c)).toMatchObject({ kind: "fee", amount: 15 });

    const third = await submitListing(owner, c);
    expect(third).toMatchObject({ paymentRequired: true, amount: 15 });
    const row = await db.listing.findUniqueOrThrow({ where: { id: c } });
    expect(row.status).toBe("DRAFT");
    expect(row.feeStatus).toBe("UNPAID");

    // Submitting again reuses the same open payment instead of creating another.
    const again = await submitListing(owner, c);
    expect(again.paymentRequired && again.paymentId).toBe(third.paymentRequired && third.paymentId);
    expect(await db.payment.count({ where: { listingId: c, status: "PENDING" } })).toBe(1);
    expect((await allowanceOf(owner)).remaining).toBe(0);
  });

  it("charges agents 10 AZN", async () => {
    const ids = [await draft(agent), await draft(agent), await draft(agent)];
    await submitListing(agent, ids[0]!);
    await submitListing(agent, ids[1]!);
    expect(await submitListing(agent, ids[2]!)).toMatchObject({ paymentRequired: true, amount: 10 });
  });

  it("a confirmed payment sends the listing to moderation, once", async () => {
    const id = await draft(owner);
    const r = await submitListing(owner, id);
    if (!r.paymentRequired) throw new Error("expected a payment");
    await markPaymentPaid(r.paymentId, { adminId: admin.id });
    await markPaymentPaid(r.paymentId, { adminId: admin.id }); // idempotent
    const row = await db.listing.findUniqueOrThrow({ where: { id } });
    expect(row.status).toBe("PENDING_REVIEW");
    expect(row.feeStatus).toBe("PAID");
    // Rejected and re-submitted: not charged again.
    await moderateListing(admin, id, "reject", "Şəkil keyfiyyətsizdir");
    expect(await submitListing(owner, id)).toEqual({ paymentRequired: false });
  });

  it("deleting a free listing does not give the free slot back", async () => {
    const used = (await allowanceOf(other)).used;
    const id = await draft(other);
    await submitListing(other, id);
    await deleteListing(other, id);
    expect((await allowanceOf(other)).used).toBe(used + 1);
  });

  it("two parallel submits cannot both take the last free slot", async () => {
    const racer = await makeUser("racer", "OWNER");
    await setSetting("freeListingLimit", 1);
    const [x, y] = [await draft(racer), await draft(racer)];
    const results = await Promise.all([submitListing(racer, x), submitListing(racer, y)]);
    expect(results.filter((r) => !r.paymentRequired)).toHaveLength(1);
    expect(results.filter((r) => r.paymentRequired)).toHaveLength(1);
    expect((await db.user.findUniqueOrThrow({ where: { id: racer.id } })).freeListingsUsed).toBe(1);
  });

  it("fees follow the admin settings", async () => {
    const cheap = await makeUser("cheap", "OWNER");
    await setSetting("freeListingLimit", 0);
    await setSetting("ownerListingFeeAzn", 3);
    const id = await draft(cheap);
    expect(await submitListing(cheap, id)).toMatchObject({ paymentRequired: true, amount: 3 });
    // A payment keeps the price it was created with.
    await setSetting("ownerListingFeeAzn", 99);
    const p = await db.payment.findFirstOrThrow({ where: { listingId: id } });
    expect(p.amount).toBe(3);
  });

  it("only the payer (or an admin) can see or cancel a payment, and nobody else can confirm one", async () => {
    const id = await draft(owner);
    const r = await submitListing(owner, id);
    if (!r.paymentRequired) throw new Error("expected a payment");
    expect(await paymentForUser(other, r.paymentId)).toBeNull();
    expect(await paymentForUser(owner, r.paymentId)).not.toBeNull();
    await expectCode(cancelOwnPayment(other, r.paymentId), "not_found");
    await expectCode(adminSetPaymentStatus(owner, r.paymentId, "FAILED", ""), "forbidden");
    await cancelOwnPayment(owner, r.paymentId);
    await expectCode(markPaymentPaid(r.paymentId, { adminId: admin.id }), "bad_status");
  });

  it("an owner cannot submit someone else's listing", async () => {
    const id = await draft(owner);
    await expectCode(submitListing(other, id), "forbidden");
  });
});

describe("VIP", () => {
  let live: string;
  beforeAll(async () => {
    const vipOwner = await makeUser("vipowner", "OWNER");
    live = await draft(vipOwner, { title: "VIP testi üçün xüsusi işıqlı mənzil" });
    await submitListing(vipOwner, live);
    await moderateListing(admin, live, "approve");
    owner = vipOwner;
  });

  it("is bought with a payment and appears only once paid", async () => {
    const p = await requestVip(owner, live);
    expect((await requestVip(owner, live)).id).toBe(p.id); // one open VIP payment
    const pay = await db.payment.findUniqueOrThrow({ where: { id: p.id } });
    expect(pay).toMatchObject({ purpose: "VIP", amount: 10, vipDays: 7, status: "PENDING" });
    expect(await db.featuredListing.count({ where: { listingId: live } })).toBe(0);

    await markPaymentPaid(p.id, { adminId: admin.id });
    const f = await db.featuredListing.findFirstOrThrow({ where: { listingId: live } });
    expect(f.source).toBe("PAID");
    expect(Math.round((f.endsAt.getTime() - f.startsAt.getTime()) / 86_400_000)).toBe(7);
  });

  it("ranks first in default search and drops back when it expires", async () => {
    // A newer, non-VIP listing matching the same search.
    const rival = await makeUser("rival", "OWNER");
    const newer = await draft(rival, { title: "VIP testi müqayisə üçün daha yeni elan" });
    await submitListing(rival, newer);
    await moderateListing(admin, newer, "approve");

    const f = parseListingFilters({ q: "VIP testi" });
    const first = await searchListings(f, "az");
    expect(first.items.map((i) => i.id)).toEqual([live, newer]);
    expect(first.items[0]?.isFeatured).toBe(true);
    // An explicit sort is honoured as-is.
    expect((await searchListings({ ...f, sort: "price_asc" }, "az")).total).toBe(2);

    await db.featuredListing.updateMany({ where: { listingId: live }, data: { endsAt: new Date(Date.now() - 1000) } });
    const after = await searchListings(f, "az");
    expect(after.items.map((i) => i.id)).toEqual([newer, live]);
    expect(after.items[1]?.isFeatured).toBe(false);
  });

  it("is refused for listings that are not live, for strangers and when switched off", async () => {
    const d = await draft(owner);
    await expectCode(requestVip(owner, d), "vip_not_live");
    await expectCode(requestVip(other, live), "vip_not_live");
    await setSetting("vipEnabled", false);
    await expectCode(requestVip(owner, live), "vip_disabled");
  });

  it("a refund ends the VIP period", async () => {
    const p = await requestVip(owner, live);
    await markPaymentPaid(p.id, { adminId: admin.id });
    await adminSetPaymentStatus(admin, p.id, "REFUNDED", "test");
    const f = await db.featuredListing.findFirstOrThrow({ where: { paymentId: p.id } });
    expect(f.endsAt.getTime()).toBeLessThanOrEqual(Date.now());
  });
});

describe("rental type and publisher filters", () => {
  it("parse from the URL and combine", () => {
    const f = parseListingFilters({ rental: "short", by: "agent" });
    expect(f.rental).toBe("short");
    expect(f.publisher).toBe("agent");
    expect(parseListingFilters({ rental: "weekly", by: "x" })).toMatchObject({ rental: undefined, publisher: undefined });
    const where = JSON.stringify(buildListingWhere(f));
    expect(where).toContain('"rentalType":"SHORT_TERM"');
    expect(where).toContain('"role":"AGENT"');
  });

  it("find short-term listings by publisher type", async () => {
    const shortOwner = await makeUser("shortowner", "OWNER");
    const shortAgent = await makeUser("shortagent", "AGENT");
    const mk = async (who: Actor, title: string) => {
      const id = await draft(who, { rentalType: "SHORT_TERM", rentalDays: "1", monthlyRent: "50", title });
      await submitListing(who, id);
      await moderateListing(admin, id, "approve");
      return id;
    };
    const o = await mk(shortOwner, "Qısamüddətli sahibkar evi filtr testi");
    const a = await mk(shortAgent, "Qısamüddətli makler evi filtr testi");
    const ids = async (q: Record<string, string>) => (await searchListings(parseListingFilters({ q: "filtr testi", ...q }), "az")).items.map((i) => i.id);
    expect(await ids({ rental: "short", by: "owner" })).toEqual([o]);
    expect(await ids({ rental: "short", by: "agent" })).toEqual([a]);
    expect((await ids({ rental: "short" })).sort()).toEqual([o, a].sort());
    expect(await ids({ rental: "long" })).toEqual([]);
    const card = (await searchListings(parseListingFilters({ q: "filtr testi", by: "agent" }), "az")).items[0]!;
    expect(card).toMatchObject({ rentalType: "SHORT_TERM", rentalDays: 1, byAgent: true });
  });
});
