// QA helper: copies two live demo listings into short-term listings owned by
// the QA owner and QA agent (create them first with scripts/qa/session.ts) and
// makes the agent's one VIP through a confirmed payment row, so cards, filters
// and the VIP section can be checked in the browser.
// Usage: tsx backend/scripts/qa/short-term.ts   (cleanup: tsx backend/scripts/qa/session.ts --cleanup)
import "dotenv/config";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../../generated/prisma/client";

const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL! }) });

async function main() {
  const [owner, agent] = await Promise.all([
    db.user.findUniqueOrThrow({ where: { email: "owner@qa.yuva.test" } }),
    db.user.findUniqueOrThrow({ where: { email: "agent@qa.yuva.test" } }),
  ]);
  const sources = await db.listing.findMany({
    where: { status: "PUBLISHED", isDemo: true, category: "ENTIRE_APARTMENT", expiresAt: { gt: new Date() } },
    take: 2,
    include: { translations: { where: { isOriginal: true } }, images: { orderBy: { position: "asc" }, take: 3 } },
  });
  const plan = [
    { who: owner, days: 3, price: 120 },
    { who: agent, days: 1, price: 55 },
  ];
  const now = new Date();
  for (const [i, src] of sources.entries()) {
    const p = plan[i]!;
    const tr = src.translations[0]!;
    const l = await db.listing.create({
      data: {
        ownerId: p.who.id,
        category: src.category,
        status: "PUBLISHED",
        rentalType: "SHORT_TERM",
        rentalDays: p.days,
        feeStatus: "FREE",
        currency: src.currency,
        monthlyRent: p.price,
        districtId: src.districtId,
        neighborhoodId: src.neighborhoodId,
        metroStationId: src.metroStationId,
        rooms: src.rooms,
        areaSqm: src.areaSqm,
        furnishing: src.furnishing,
        utilities: "INCLUDED",
        availableFrom: now,
        publishedAt: now,
        expiresAt: new Date(now.getTime() + 30 * 86_400_000),
        translations: { create: { locale: tr.locale, title: `QA qısamüddətli: ${tr.title}`.slice(0, 120), description: tr.description, isOriginal: true } },
        images: { create: src.images.map((im, n) => ({ storageKey: `qa-${Date.now()}-${i}-${n}`, url: im.url, width: im.width, height: im.height, sizeBytes: im.sizeBytes, mimeType: im.mimeType, position: n })) },
      },
    });
    if (p.who.id === agent.id) {
      const pay = await db.payment.create({ data: { userId: agent.id, listingId: l.id, purpose: "VIP", amount: 10, vipDays: 7, status: "PAID", paidAt: now, note: "QA" } });
      await db.featuredListing.create({ data: { listingId: l.id, source: "PAID", startsAt: now, endsAt: new Date(now.getTime() + 7 * 86_400_000), paymentId: pay.id, createdById: agent.id } });
    }
    console.log(`created ${l.id} (${p.days} days, ${p.price})`);
  }
}

main().finally(() => db.$disconnect());
