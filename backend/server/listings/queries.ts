import "server-only";
import { cache } from "react";
import { db } from "@/server/db";
import type { Prisma } from "@/generated/prisma/client";
import type { AppLocale } from "@/i18n/routing";
import { nameOf, nameSelect } from "@/lib/i18n-data";
import { UNIVERSITY_RADIUS_KM, approxPosition, distanceKm, ownAreaPosition, spread, universityNearness, universityPosition, type LatLng } from "@/lib/baku-geo";
import { PAGE_SIZE, SEGMENTS, WHOLE_UNIT_CATEGORIES, type Segment } from "@/lib/domain";
import type { ListingFilters } from "@/lib/search/listing-filters";
import { rentalCosts, type Total } from "@/lib/costs";
import { listingInCity, listingInCountry } from "@/server/countries";
import { getRates } from "@/server/exchange-rates";
import { convertBound, type Rates } from "@/lib/money";

/** A listing is publicly visible only while published, unexpired and its owner is active. */
export function publicListingWhere(now = new Date()): Prisma.ListingWhereInput {
  return { status: "PUBLISHED", expiresAt: { gt: now }, owner: { status: "ACTIVE" } };
}

const cardSelect = (locale: AppLocale) =>
  ({
    id: true,
    category: true,
    rentalType: true,
    rentalDays: true,
    currency: true,
    monthlyRent: true,
    pricePerPlace: true,
    deposit: true,
    commissionType: true,
    commissionValue: true,
    utilitiesCost: true,
    internet: true,
    internetCost: true,
    otherCosts: true,
    costSharers: true,
    availability: true,
    rooms: true,
    areaSqm: true,
    residentsCount: true,
    availableSpaces: true,
    furnishing: true,
    utilities: true,
    genderPreference: true,
    availableFrom: true,
    isVerified: true,
    isDemo: true,
    publishedAt: true,
    originalLocale: true,
    addressPublic: true,
    districtId: true,
    district: { select: nameSelect },
    neighborhood: { select: { slug: true, latitude: true, longitude: true, ...nameSelect } },
    metroStation: { select: { line: true, slug: true, latitude: true, longitude: true, ...nameSelect } },
    university: { select: { shortName: true, slug: true, latitude: true, longitude: true, districtId: true } },
    owner: { select: { name: true, role: true, agentProfile: { select: { verificationStatus: true, companyName: true } } } },
    translations: {
      where: { OR: [{ locale }, { isOriginal: true }] },
      select: { locale: true, title: true, isOriginal: true, isMachine: true },
    },
    images: { orderBy: { position: "asc" }, take: 1, select: { url: true, width: true, height: true } },
    featured: { where: { startsAt: { lte: new Date() }, endsAt: { gt: new Date() } }, select: { id: true }, take: 1 },
  }) satisfies Prisma.ListingSelect;

/**
 * VIP right now. Expiry needs no job: a period whose end has passed simply no
 * longer matches, so the listing drops back to normal ranking on its own.
 */
export const vipWhere = (now = new Date()): Prisma.ListingWhereInput => ({ featured: { some: { startsAt: { lte: now }, endsAt: { gt: now } } } });

type CardRow = Prisma.ListingGetPayload<{ select: ReturnType<typeof cardSelect> }>;

export interface ListingCardData {
  id: string;
  category: CardRow["category"];
  rentalType: CardRow["rentalType"];
  /** Short-term: the stay `monthlyRent` is the total price for. */
  rentalDays: number | null;
  title: string;
  /** true when the title is shown in a language other than the visitor's */
  titleLocale: AppLocale;
  /** ISO 4217 currency of every amount on the card (the listing's own). */
  currency: string;
  monthlyRent: number;
  pricePerPlace: boolean;
  commission: boolean;
  rooms: number | null;
  areaSqm: number | null;
  residentsCount: number | null;
  availableSpaces: number | null;
  furnishing: CardRow["furnishing"];
  utilities: CardRow["utilities"];
  /** Estimated monthly total (rent + running costs); see lib/costs. */
  monthlyTotal: Total;
  availability: CardRow["availability"];
  genderPreference: CardRow["genderPreference"];
  availableFrom: Date;
  isVerified: boolean;
  isDemo: boolean;
  isFeatured: boolean;
  byAgent: boolean;
  agentVerified: boolean;
  /** Agency name for agents, first name for private people. */
  ownerName: string;
  publishedAt: Date | null;
  district: string;
  neighborhood: string | null;
  metro: { name: string; line: "RED" | "GREEN" | "PURPLE" } | null;
  university: string | null;
  addressPublic: string | null;
  image: { url: string; width: number; height: number } | null;
}

export function pickTranslation<T extends { locale: string; isOriginal: boolean }>(rows: T[], locale: AppLocale): T | undefined {
  return rows.find((t) => t.locale === locale) ?? rows.find((t) => t.isOriginal) ?? rows[0];
}

/** A card names its university only when the listing really is near it. */
function nearbyUniversityLabel(row: CardRow): string | null {
  return row.university && universityNearness(row, row.university) ? row.university.shortName : null;
}

function toCard(row: CardRow, locale: AppLocale): ListingCardData {
  const tr = pickTranslation(row.translations, locale);
  return {
    id: row.id,
    category: row.category,
    rentalType: row.rentalType,
    rentalDays: row.rentalDays,
    title: tr?.title ?? "—",
    titleLocale: (tr?.locale as AppLocale) ?? row.originalLocale,
    currency: row.currency,
    monthlyRent: row.monthlyRent,
    pricePerPlace: row.pricePerPlace,
    commission: row.commissionType !== "NONE",
    rooms: row.rooms,
    areaSqm: row.areaSqm,
    residentsCount: row.residentsCount,
    availableSpaces: row.availableSpaces,
    furnishing: row.furnishing,
    utilities: row.utilities,
    monthlyTotal: rentalCosts(row).monthly,
    availability: row.availability,
    genderPreference: row.genderPreference,
    availableFrom: row.availableFrom,
    isVerified: row.isVerified,
    isDemo: row.isDemo,
    isFeatured: row.featured.length > 0,
    byAgent: row.owner.role === "AGENT",
    agentVerified: row.owner.agentProfile?.verificationStatus === "VERIFIED",
    ownerName:
      row.owner.role === "AGENT"
        ? (row.owner.agentProfile?.companyName ?? row.owner.name)
        : (row.owner.name.split(" ")[0] ?? row.owner.name),
    publishedAt: row.publishedAt,
    district: nameOf(row.district, locale),
    neighborhood: row.neighborhood ? nameOf(row.neighborhood, locale) : null,
    metro: row.metroStation ? { name: nameOf(row.metroStation, locale), line: row.metroStation.line } : null,
    university: nearbyUniversityLabel(row),
    addressPublic: row.addressPublic,
    image: row.images[0] ?? null,
  };
}

/**
 * A monthly-rent range typed in `from`, matched against listings in any
 * currency: each currency gets the range converted at current rates. Without
 * a rate a currency is left out rather than compared as if it were `from`.
 */
export function priceRangeWhere(min: number | undefined, max: number | undefined, from: string | undefined, rates: Rates | null): Prisma.ListingWhereInput {
  // Ranges from before listings had currencies (old links, saved searches) compare raw amounts.
  if (!from) return { monthlyRent: { gte: min, lte: max } };
  const currencies = [...new Set([from, ...Object.keys(rates ?? {})])];
  const or: Prisma.ListingWhereInput[] = [];
  for (const c of currencies) {
    const lo = min === undefined ? undefined : convertBound(min, from, c, rates, "min");
    const hi = max === undefined ? undefined : convertBound(max, from, c, rates, "max");
    if (lo === null || hi === null) continue;
    or.push({ currency: c, monthlyRent: { gte: lo, lte: hi } });
  }
  return { OR: or };
}

/** Rates for a price filter, fetched only when the filter has a price range in a given currency. */
export async function ratesForFilters(f: ListingFilters): Promise<Rates | null> {
  if (!f.priceCurrency || (f.priceMin === undefined && f.priceMax === undefined)) return null;
  return (await getRates())?.rates ?? null;
}

/** Translates URL filters into an indexed Prisma where clause. */
export function buildListingWhere(f: ListingFilters, segment?: Segment, now = new Date(), rates: Rates | null = null): Prisma.ListingWhereInput {
  const and: Prisma.ListingWhereInput[] = [publicListingWhere(now)];
  const allowed = segment ? [...SEGMENTS[segment]] : undefined;
  const cats = f.categories.length ? f.categories : allowed;
  if (cats) and.push({ category: { in: cats } });
  if (f.country) and.push(listingInCountry(f.country));
  if (f.city) and.push(listingInCity(f.city));
  if (f.district) and.push({ district: { slug: f.district } });
  if (f.neighborhood) and.push({ neighborhood: { slug: f.neighborhood } });
  if (f.metro) and.push({ metroStation: { slug: f.metro } });
  if (f.priceMin !== undefined || f.priceMax !== undefined) {
    and.push(priceRangeWhere(f.priceMin, f.priceMax, f.priceCurrency, rates));
    // A short stay's price is for the whole 1–5 day stay, not a month: a monthly
    // budget never matches it unless short stays were asked for.
    if (f.rental !== "short") and.push({ rentalType: "LONG_TERM" });
  }
  if (f.rooms) and.push({ rooms: f.rooms >= 4 ? { gte: 4 } : f.rooms });
  // Free places are recorded for shared homes only; a whole flat is free as a whole, so it stays in.
  if (f.spaces) and.push({ OR: [{ availableSpaces: { gte: f.spaces } }, { category: { in: [...WHOLE_UNIT_CATEGORIES] } }] });
  if (f.furnishing) and.push({ furnishing: f.furnishing });
  if (f.utilities === "included") and.push({ utilities: "INCLUDED" });
  if (f.utilities === "excluded") and.push({ utilities: { in: ["PARTLY", "NOT_INCLUDED"] } });
  if (f.available) and.push({ availability: "AVAILABLE" });
  if (f.rental) and.push({ rentalType: f.rental === "short" ? "SHORT_TERM" : "LONG_TERM" });
  if (f.publisher === "agent") and.push({ owner: { role: "AGENT" } });
  if (f.publisher === "owner") and.push({ owner: { role: { not: "AGENT" } } });
  if (f.verifiedOwner)
    and.push({
      OR: [
        { owner: { role: "AGENT", agentProfile: { verificationStatus: "VERIFIED" } } },
        { owner: { role: { not: "AGENT" }, profile: { verificationStatus: "VERIFIED" } } },
      ],
    });
  if (f.moveIn) and.push({ availableFrom: { lte: new Date(`${f.moveIn}T00:00:00Z`) } });
  // The minimum-term filter is about monthly leases; short stays have none.
  if (f.duration) and.push({ rentalType: "LONG_TERM", minDurationMonths: { lte: f.duration } });
  if (f.verified) and.push({ isVerified: true });
  if (f.postedWithin) and.push({ publishedAt: { gte: new Date(now.getTime() - f.postedWithin * 86_400_000) } });
  if (f.gender && f.gender !== "ANY") and.push({ genderPreference: { in: ["ANY", f.gender] } });
  if (f.q) {
    and.push({
      translations: {
        some: {
          OR: [
            { title: { contains: f.q, mode: "insensitive" } },
            { description: { contains: f.q, mode: "insensitive" } },
          ],
        },
      },
    });
  }
  return { AND: and };
}

/**
 * Price order compares the dollar price (listings may be priced in different
 * currencies) and puts monthly rentals before short stays, whose price is for
 * a few days and would otherwise always look cheapest.
 */
function orderOf(sort: ListingFilters["sort"]): Prisma.ListingOrderByWithRelationInput[] {
  if (sort === "price_asc" || sort === "price_desc") {
    const dir = sort === "price_asc" ? "asc" : "desc";
    return [{ rentalType: "asc" }, { sortPrice: { sort: dir, nulls: "last" } }, { monthlyRent: dir }, { publishedAt: "desc" }];
  }
  return [{ publishedAt: "desc" }, { id: "desc" }];
}

const placeFields = { slug: true, latitude: true, longitude: true } as const;
/** A district with what approxPosition needs to fall back to it, then to its city. */
const districtPlaceSelect = { select: { ...placeFields, city: { select: { latitude: true, longitude: true } } } } as const;

/**
 * Narrows listings to those whose own area (metro station, else neighborhood,
 * exactly as ownAreaPosition decides) is within UNIVERSITY_RADIUS_KM of
 * `center`. Areas are few, so they are measured here and the database gets a
 * plain id filter instead of every listing being loaded and measured.
 */
async function nearAreaWhere(center: LatLng): Promise<Prisma.ListingWhereInput> {
  const [metros, hoods] = await Promise.all([
    db.metroStation.findMany({ select: { id: true, ...placeFields } }),
    db.neighborhood.findMany({ select: { id: true, ...placeFields } }),
  ]);
  const nearMetro: string[] = [];
  const unplacedMetro: string[] = [];
  for (const m of metros) {
    const at = ownAreaPosition({ metroStation: m });
    if (!at) unplacedMetro.push(m.id);
    else if (distanceKm(center, at) <= UNIVERSITY_RADIUS_KM) nearMetro.push(m.id);
  }
  const nearHood = hoods.filter((h) => {
    const at = ownAreaPosition({ neighborhood: h });
    return at && distanceKm(center, at) <= UNIVERSITY_RADIUS_KM;
  }).map((h) => h.id);
  return {
    OR: [
      { metroStationId: { in: nearMetro } },
      { AND: [{ OR: [{ metroStationId: null }, { metroStationId: { in: unplacedMetro } }] }, { neighborhoodId: { in: nearHood } }] },
    ],
  };
}

/**
 * Listings matching `where` whose own area lies within UNIVERSITY_RADIUS_KM of
 * `center`, nearest first. Positions are area-level (metro station or
 * neighborhood); listings with only a district are left out because their
 * distance cannot be judged. The radius is applied in the database first, so
 * the cap below is only a safety net.
 */
async function listingsNearPoint(center: LatLng, where: Prisma.ListingWhereInput) {
  const rows = await db.listing.findMany({
    where: { AND: [where, await nearAreaWhere(center)] },
    orderBy: { publishedAt: "desc" },
    take: 10_000,
    select: {
      id: true,
      monthlyRent: true,
      sortPrice: true,
      rentalType: true,
      publishedAt: true,
      metroStation: { select: placeFields },
      neighborhood: { select: placeFields },
    },
  });
  return rows
    .map((r) => {
      const at = ownAreaPosition(r);
      return {
        id: r.id,
        price: r.sortPrice,
        monthlyRent: r.monthlyRent,
        short: r.rentalType === "SHORT_TERM",
        publishedAt: r.publishedAt,
        km: at ? distanceKm(center, at) : Infinity,
      };
    })
    .filter((r) => r.km <= UNIVERSITY_RADIUS_KM)
    .sort((a, b) => a.km - b.km || (b.publishedAt?.getTime() ?? 0) - (a.publishedAt?.getTime() ?? 0));
}

function formatKm(km: number, locale: AppLocale) {
  return new Intl.NumberFormat(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(Math.max(0.1, km));
}

/**
 * "Near a university" search: distance from the campus, not the owner's
 * university tag. The default order ("newest" in the URL) is nearest first.
 */
async function searchNearUniversity(f: ListingFilters & { university: string }, locale: AppLocale, segment?: Segment) {
  const uni = await db.university.findUnique({ where: { slug: f.university }, select: { shortName: true, ...placeFields } });
  const center = uni ? universityPosition(uni) : null;
  if (!uni || !center) return { items: [], total: 0, page: 1, pageCount: 1 };
  const near = await listingsNearPoint(center, buildListingWhere(f, segment, new Date(), await ratesForFilters(f)));
  if (f.sort === "price_asc" || f.sort === "price_desc") {
    // Same order as orderOf: monthly rentals first, then the dollar price (unknown last).
    const dir = f.sort === "price_asc" ? 1 : -1;
    const price = (r: (typeof near)[number]) => r.price ?? (dir === 1 ? Infinity : -Infinity);
    near.sort((a, b) => Number(a.short) - Number(b.short) || dir * (price(a) - price(b)) || dir * (a.monthlyRent - b.monthlyRent) || a.km - b.km);
  }
  if (f.sort === "newest" && near.length) {
    // VIP listings first (nearest first among them), then everyone else by distance.
    const vip = new Set((await db.listing.findMany({ where: { AND: [{ id: { in: near.map((r) => r.id) } }, vipWhere()] }, select: { id: true } })).map((r) => r.id));
    near.sort((a, b) => Number(vip.has(b.id)) - Number(vip.has(a.id)));
  }
  const total = near.length;
  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const page = Math.min(f.page, pageCount);
  const slice = near.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  const km = new Map(slice.map((r) => [r.id, r.km]));
  const items = (await cardsByIds(locale, slice.map((r) => r.id))).map((c) => ({
    ...c,
    university: `${uni.shortName} · ${formatKm(km.get(c.id)!, locale)} km`,
  }));
  return { items, total, page, pageCount };
}

/** Live listing counts within walking radius of each university, keyed by slug. */
export async function countsNearUniversities(unis: { slug: string; latitude: number | null; longitude: number | null }[], segment?: Segment) {
  // Counted per area in the database (a few hundred groups), not per listing in memory.
  const grouped = await db.listing.groupBy({
    by: ["metroStationId", "neighborhoodId"],
    where: { AND: [publicListingWhere(), segment ? { category: { in: [...SEGMENTS[segment]] } } : {}] },
    _count: { _all: true },
  });
  const [metros, hoods] = await Promise.all([
    db.metroStation.findMany({ select: { id: true, ...placeFields } }),
    db.neighborhood.findMany({ select: { id: true, ...placeFields } }),
  ]);
  const metroById = new Map(metros.map((m) => [m.id, m]));
  const hoodById = new Map(hoods.map((h) => [h.id, h]));
  const spots = grouped
    .map((g) => ({
      at: ownAreaPosition({ metroStation: g.metroStationId ? metroById.get(g.metroStationId) : null, neighborhood: g.neighborhoodId ? hoodById.get(g.neighborhoodId) : null }),
      n: g._count._all,
    }))
    .filter((s): s is { at: LatLng; n: number } => s.at !== null);
  return new Map(
    unis.map((u) => {
      const c = universityPosition(u);
      return [u.slug, c ? spots.reduce((sum, s) => sum + (distanceKm(c, s.at) <= UNIVERSITY_RADIUS_KM ? s.n : 0), 0) : 0] as const;
    }),
  );
}

export interface MapPoint {
  id: string;
  title: string;
  currency: string;
  monthlyRent: number;
  position: LatLng;
  image: string | null;
}

/**
 * Every listing matching the filters (capped) for the map view, placed at
 * area level like the detail-page map — never at the private address.
 * Listings with only a district are placed at the district centre.
 */
export async function searchMapPoints(f: ListingFilters, locale: AppLocale, segment?: Segment) {
  let where = buildListingWhere(f, segment, new Date(), await ratesForFilters(f));
  let center: LatLng | null = null;
  if (f.university) {
    const uni = await db.university.findUnique({ where: { slug: f.university }, select: placeFields });
    center = uni ? universityPosition(uni) : null;
    if (!center) return { points: [] as MapPoint[], center, capped: false };
    const near = await listingsNearPoint(center, where);
    where = { id: { in: near.map((r) => r.id).slice(0, 401) } };
  }
  const rows = await db.listing.findMany({
    where,
    orderBy: orderOf(f.sort),
    take: 401,
    select: {
      id: true,
      currency: true,
      monthlyRent: true,
      district: districtPlaceSelect,
      metroStation: placeSelect,
      neighborhood: placeSelect,
      university: placeSelect,
      translations: { where: { OR: [{ locale }, { isOriginal: true }] }, select: { locale: true, title: true, isOriginal: true } },
      images: { orderBy: { position: "asc" }, take: 1, select: { url: true } },
    },
  });
  const points: MapPoint[] = rows.slice(0, 400).map((r) => ({
    id: r.id,
    title: pickTranslation(r.translations, locale)?.title ?? "—",
    currency: r.currency,
    monthlyRent: r.monthlyRent,
    position: spread(approxPosition(r), r.id),
    image: r.images[0]?.url ?? null,
  }));
  return { points, center, capped: rows.length > 400 };
}

/**
 * Search results. With the default order, live VIP listings come first (newest
 * first among them) and the rest follow; an explicit price sort is honoured
 * as-is. Paging runs across both groups as one list.
 */
export async function searchListings(f: ListingFilters, locale: AppLocale, segment?: Segment) {
  if (f.university) return searchNearUniversity({ ...f, university: f.university }, locale, segment);
  const now = new Date();
  const where = buildListingWhere(f, segment, now, await ratesForFilters(f));
  const total = await db.listing.count({ where });
  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const page = Math.min(f.page, pageCount);
  const skip = (page - 1) * PAGE_SIZE;
  const select = cardSelect(locale);
  if (f.sort !== "newest") {
    const rows = await db.listing.findMany({ where, orderBy: orderOf(f.sort), skip, take: PAGE_SIZE, select });
    return { items: rows.map((r) => toCard(r, locale)), total, page, pageCount };
  }
  const vip = { AND: [where, vipWhere(now)] };
  const rest = { AND: [where, { NOT: vipWhere(now) }] };
  const vipTotal = await db.listing.count({ where: vip });
  const vipRows = skip < vipTotal ? await db.listing.findMany({ where: vip, orderBy: orderOf(f.sort), skip, take: PAGE_SIZE, select }) : [];
  const restTake = PAGE_SIZE - vipRows.length;
  const restRows = restTake > 0 ? await db.listing.findMany({ where: rest, orderBy: orderOf(f.sort), skip: Math.max(0, skip - vipTotal), take: restTake, select }) : [];
  return { items: [...vipRows, ...restRows].map((r) => toCard(r, locale)), total, page, pageCount };
}

export async function listingCards(
  locale: AppLocale,
  where: Prisma.ListingWhereInput,
  take: number,
  orderBy: Prisma.ListingOrderByWithRelationInput[] = [{ publishedAt: "desc" }],
) {
  const rows = await db.listing.findMany({
    where: { AND: [publicListingWhere(), where] },
    orderBy,
    take,
    select: cardSelect(locale),
  });
  return rows.map((r) => toCard(r, locale));
}

export async function featuredListingCards(locale: AppLocale, take: number, segment?: Segment, country?: string) {
  const now = new Date();
  return listingCards(
    locale,
    {
      ...vipWhere(now),
      ...(segment ? { category: { in: [...SEGMENTS[segment]] } } : {}),
      ...(country ? listingInCountry(country) : {}),
    },
    take,
  );
}

export async function cardsByIds(locale: AppLocale, ids: string[]) {
  if (!ids.length) return [];
  const rows = await db.listing.findMany({ where: { id: { in: ids } }, select: cardSelect(locale) });
  const byId = new Map(rows.map((r) => [r.id, toCard(r, locale)]));
  return ids.map((id) => byId.get(id)).filter((c): c is ListingCardData => Boolean(c));
}

/** Full listing for the detail page. Non-public listings are returned only to the owner or an admin. */
export const getListingDetail = cache(async (id: string, viewer: { id: string; role: string } | null) => {
  if (!/^[a-z0-9]{10,40}$/.test(id)) return null;
  const listing = await db.listing.findUnique({
    where: { id },
    include: {
      translations: true,
      images: { orderBy: { position: "asc" } },
      amenities: { include: { amenity: true }, orderBy: { amenity: { sortOrder: "asc" } } },
      district: { include: { city: { include: { country: { select: { code: true, currency: true } } } } } },
      neighborhood: true,
      metroStation: true,
      university: { include: { nearestMetro: true } },
      owner: {
        select: {
          id: true,
          name: true,
          role: true,
          status: true,
          createdAt: true,
          agentProfile: true,
          profile: { select: { verificationStatus: true, languages: true } },
        },
      },
      featured: { where: { startsAt: { lte: new Date() }, endsAt: { gt: new Date() } }, take: 1 },
    },
  });
  if (!listing) return null;
  const isPublic =
    listing.status === "PUBLISHED" && (listing.expiresAt ?? new Date(0)) > new Date() && listing.owner.status === "ACTIVE";
  const canManage = !!viewer && (viewer.id === listing.ownerId || viewer.role === "ADMIN");
  if (!isPublic && !canManage) return null;
  return { listing, isPublic, canManage };
});

export type ListingDetail = NonNullable<Awaited<ReturnType<typeof getListingDetail>>>;

export async function similarListings(locale: AppLocale, l: { id: string; category: string; districtId: string; monthlyRent: number }) {
  return listingCards(
    locale,
    {
      id: { not: l.id },
      category: l.category as CardRow["category"],
      OR: [{ districtId: l.districtId }, { monthlyRent: { gte: Math.round(l.monthlyRent * 0.75), lte: Math.round(l.monthlyRent * 1.25) } }],
    },
    4,
  );
}

const placeSelect = { select: { slug: true, latitude: true, longitude: true } } as const;

export interface NearbyMapPoint {
  id: string;
  title: string;
  currency: string;
  monthlyRent: number;
  pricePerPlace: boolean;
  category: CardRow["category"];
  image: string | null;
  position: [number, number];
  distanceKm: number;
}

/**
 * Public listings around a listing, positioned at area level (see
 * approxPosition). Candidates are capped so the page stays cheap; the
 * nearest `take` within `radiusKm` are returned.
 */
export async function nearbyListings(
  locale: AppLocale,
  l: { id: string; district: { slug: string }; metroStation: PlaceRow; neighborhood: PlaceRow; university: PlaceRow },
  radiusKm = 4,
  take = 15,
) {
  const center = approxPosition(l);
  const rows = await db.listing.findMany({
    where: { AND: [publicListingWhere(), { id: { not: l.id } }] },
    orderBy: { publishedAt: "desc" },
    take: 500,
    select: {
      id: true,
      category: true,
      currency: true,
      monthlyRent: true,
      pricePerPlace: true,
      district: districtPlaceSelect,
      metroStation: placeSelect,
      neighborhood: placeSelect,
      university: placeSelect,
      translations: { where: { OR: [{ locale }, { isOriginal: true }] }, select: { locale: true, title: true, isOriginal: true } },
      images: { orderBy: { position: "asc" }, take: 1, select: { url: true } },
    },
  });
  const points: NearbyMapPoint[] = rows
    .map((r) => {
      const base = approxPosition(r);
      return {
        id: r.id,
        title: pickTranslation(r.translations, locale)?.title ?? "—",
        currency: r.currency,
        monthlyRent: r.monthlyRent,
        pricePerPlace: r.pricePerPlace,
        category: r.category,
        image: r.images[0]?.url ?? null,
        position: spread(base, r.id),
        distanceKm: distanceKm(center, base),
      };
    })
    .filter((p) => p.distanceKm <= radiusKm)
    .sort((a, b) => a.distanceKm - b.distanceKm)
    .slice(0, take);
  return { center, points };
}

type PlaceRow = { slug: string; latitude: number | null; longitude: number | null } | null;

/**
 * Universities within walking radius of the listing's own area (metro station
 * or neighborhood), nearest first. Empty when only the district is known —
 * too coarse to give a distance.
 */
export async function universitiesNear(l: { metroStation: PlaceRow; neighborhood: PlaceRow }, locale: AppLocale) {
  const at = ownAreaPosition(l);
  if (!at) return [];
  const unis = await db.university.findMany({ select: { slug: true, shortName: true, latitude: true, longitude: true, ...nameSelect } });
  return unis
    .map((u) => {
      const c = universityPosition(u);
      return { slug: u.slug, shortName: u.shortName, name: nameOf(u, locale), km: c ? distanceKm(at, c) : Infinity };
    })
    .filter((u) => u.km <= UNIVERSITY_RADIUS_KM)
    .sort((a, b) => a.km - b.km)
    .slice(0, 4);
}

/**
 * The terms an owner set on their most recent listing, to start the next one
 * with: an owner or realtor usually rents on the same conditions every time.
 * Only terms and contact details carry over, never the home's own facts.
 */
export async function lastListingTerms(ownerId: string) {
  const last = await db.listing.findFirst({
    where: { ownerId },
    orderBy: { createdAt: "desc" },
    select: {
      currency: true,
      deposit: true,
      commissionType: true,
      commissionValue: true,
      utilities: true,
      minDurationMonths: true,
      contactName: true,
      contactPhone: true,
      contactWhatsapp: true,
      contactPreference: true,
      translations: { where: { isOriginal: true }, select: { paymentTerms: true, rules: true } },
    },
  });
  if (!last) return null;
  const { translations, ...terms } = last;
  return { ...terms, paymentTerms: translations[0]?.paymentTerms ?? "", rules: translations[0]?.rules ?? "" };
}
