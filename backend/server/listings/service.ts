import "server-only";
import { refreshSortPrices } from "@/server/exchange-rates";
import { after } from "next/server";
import { db } from "@/server/db";
import { ServiceError } from "@/server/errors";
import { audit } from "@/server/audit";
import { notifySearchMatches } from "@/server/notifications";
import { cancelListingPayments, lockListing, settlePublication, type Settlement } from "@/server/billing";
import { getSettings } from "@/server/settings";
import { storage } from "@/server/storage/driver";
import { objectKey, processImage } from "@/server/storage/images";
import { AVAILABILITY, CONFIRM_STALE_DAYS, MAX_IMAGES, type Availability } from "@/lib/domain";
import { universityNearness } from "@/lib/baku-geo";
import { listingInputSchema, normalizeListingInput, type ListingInput } from "@/lib/validation/listing";
import { fieldErrorsOf } from "@/lib/validation/helpers";
import { assertEmailVerified } from "@/server/auth/verified";
import { noticeModeration } from "@/server/owner-notices";
import type { Locale, Prisma, Role } from "@/generated/prisma/client";

export interface Actor {
  id: string;
  role: Role;
}

const ACTIVE_STATUSES = ["PENDING_REVIEW", "PUBLISHED"] as const;

export function parseListingInput(raw: Record<string, unknown>): ListingInput {
  const parsed = listingInputSchema.safeParse(raw);
  if (!parsed.success) throw new ServiceError("validation", fieldErrorsOf(parsed.error));
  return parsed.data;
}

async function loadOwned(actor: Actor, id: string) {
  const listing = await db.listing.findUnique({
    where: { id },
    select: { id: true, ownerId: true, status: true, feeStatus: true, expiresAt: true, originalLocale: true, publishedAt: true, _count: { select: { images: true } } },
  });
  if (!listing) throw new ServiceError("not_found");
  if (listing.ownerId !== actor.id && actor.role !== "ADMIN") throw new ServiceError("forbidden");
  return listing;
}

/** How many listings may be live (pending + published) at once for this user. */
export async function listingQuota(actor: Actor): Promise<number> {
  if (actor.role === "ADMIN") return Number.POSITIVE_INFINITY;
  const settings = await getSettings();
  if (actor.role === "AGENT") {
    const sub = await db.subscription.findFirst({
      where: { userId: actor.id, status: "ACTIVE", endsAt: { gt: new Date() } },
      include: { package: true },
      orderBy: { endsAt: "desc" },
    });
    return sub ? sub.package.listingLimit : settings.agentFreeListingLimit;
  }
  return settings.userListingLimit;
}

/** Live listings that count toward the active-listing cap. Paid listings are bought outright and never count. */
export const quotaCountWhere = (ownerId: string): Prisma.ListingWhereInput => ({
  ownerId,
  status: { in: [...ACTIVE_STATUSES] },
  OR: [{ feeStatus: null }, { feeStatus: { not: "PAID" } }],
});

async function assertQuota(actor: Actor, excludeId?: string, feeStatus?: string | null) {
  if (feeStatus === "PAID") return;
  const [quota, used] = await Promise.all([
    listingQuota(actor),
    db.listing.count({ where: { ...quotaCountWhere(actor.id), ...(excludeId ? { id: { not: excludeId } } : {}) } }),
  ]);
  if (used >= quota) throw new ServiceError("quota");
}

/**
 * Moves a listing into moderation after settling its publication fee, in one
 * transaction with the listing row locked. When a payment is required the
 * listing stays where it is and the open payment is returned instead.
 */
async function enterReview(actor: Actor, id: string, from: readonly string[], extra: Prisma.ListingUpdateInput = {}): Promise<Settlement> {
  return db.$transaction(async (tx) => {
    await lockListing(tx, id);
    const l = await tx.listing.findUnique({ where: { id }, select: { id: true, status: true, feeStatus: true } });
    if (!l) throw new ServiceError("not_found");
    if (!from.includes(l.status)) throw new ServiceError("bad_status");
    const settled = await settlePublication(tx, actor, l);
    if (settled.paymentRequired) return settled;
    const now = new Date();
    await tx.listing.update({
      where: { id },
      data: { status: "PENDING_REVIEW", submittedAt: now, rejectionReason: null, availabilityConfirmedAt: now, ...extra },
    });
    return settled;
  });
}

/**
 * Only real ids from the reference tables are accepted; a neighborhood must
 * belong to the district, the metro station and university must be in the
 * district's city, and a tagged university must really be nearby.
 */
const place = { slug: true, latitude: true, longitude: true } as const;

async function assertReferences(v: ReturnType<typeof normalizeListingInput>, amenityIds: string[]) {
  const [district, neighborhood, metro, university, amenities, currency] = await Promise.all([
    db.district.findUnique({ where: { id: v.districtId }, select: { id: true, cityId: true } }),
    v.neighborhoodId ? db.neighborhood.findUnique({ where: { id: v.neighborhoodId }, select: { districtId: true, ...place } }) : null,
    v.metroStationId ? db.metroStation.findUnique({ where: { id: v.metroStationId }, select: { cityId: true, ...place } }) : null,
    v.universityId ? db.university.findUnique({ where: { id: v.universityId }, select: { districtId: true, cityId: true, ...place } }) : null,
    amenityIds.length ? db.amenity.count({ where: { id: { in: amenityIds } } }) : 0,
    // Listings may be priced in the currency of any active market.
    db.country.findFirst({ where: { isActive: true, currency: v.currency }, select: { id: true } }),
  ]);
  const errors: Record<string, string> = {};
  if (!district) errors.districtId = "choice";
  if (v.neighborhoodId && (!neighborhood || neighborhood.districtId !== v.districtId)) errors.neighborhoodId = "choice";
  if (v.metroStationId && (!metro || (district && metro.cityId !== district.cityId))) errors.metroStationId = "choice";
  if (v.universityId && (!university || (district && university.cityId !== district.cityId))) errors.universityId = "choice";
  else if (university && !errors.neighborhoodId && !universityNearness({ districtId: v.districtId, metroStation: metro, neighborhood }, university))
    errors.universityId = "uniTooFar";
  if (amenities !== new Set(amenityIds).size) errors.amenityIds = "choice";
  if (!currency) errors.currency = "choice";
  if (Object.keys(errors).length) throw new ServiceError("validation", errors);
}

export async function createListing(actor: Actor, input: ListingInput) {
  const data = normalizeListingInput(input);
  const amenityIds = [...new Set(input.amenityIds)];
  await assertReferences(data, amenityIds);
  const draftCount = await db.listing.count({ where: { ownerId: actor.id, status: "DRAFT" } });
  if (draftCount >= 10) throw new ServiceError("too_many_drafts");

  const listing = await db.listing.create({
    data: {
      ...data,
      ownerId: actor.id,
      status: "DRAFT",
      translations: {
        create: {
          locale: data.originalLocale,
          title: input.title,
          description: input.description,
          paymentTerms: input.paymentTerms ?? null,
          rules: input.rules ?? null,
          isOriginal: true,
        },
      },
      amenities: { create: amenityIds.map((amenityId) => ({ amenityId })) },
    },
    select: { id: true },
  });
  await refreshSortPrices(listing.id);
  return listing;
}

/** What a copy takes over from its source: the listing's content, never its status, payments or photos. */
const COPY_FIELDS = [
  "category", "propertyType", "rentalType", "rentalDays", "originalLocale", "currency", "monthlyRent", "pricePerPlace",
  "deposit", "commissionType", "commissionValue", "utilitiesCost", "internetCost", "otherCosts", "otherCostsNote", "costSharers",
  "districtId", "neighborhoodId", "metroStationId", "universityId", "addressPrivate", "addressPublic", "latitude", "longitude",
  "rooms", "bathrooms", "areaSqm", "floor", "totalFloors", "residentsCount", "availableSpaces", "furnishing", "utilities",
  "internet", "heating", "airConditioning", "genderPreference", "availableFrom", "minDurationMonths", "videoUrl",
  "contactName", "contactPhone", "contactWhatsapp", "contactPreference",
] as const satisfies readonly (keyof Prisma.ListingUncheckedCreateInput)[];

/**
 * "List another one like this": a new draft with the source's content and
 * original text, for an owner with several similar homes. Photos are not
 * copied (each home needs its own) and the copy is priced and moderated anew.
 */
export async function copyListing(actor: Actor, id: string) {
  const owned = await loadOwned(actor, id);
  if (owned.ownerId !== actor.id) throw new ServiceError("forbidden");
  const draftCount = await db.listing.count({ where: { ownerId: actor.id, status: "DRAFT" } });
  if (draftCount >= 10) throw new ServiceError("too_many_drafts");
  const src = await db.listing.findUniqueOrThrow({
    where: { id },
    include: { translations: { where: { isOriginal: true } }, amenities: { select: { amenityId: true } } },
  });
  const original = src.translations[0];
  const data = Object.fromEntries(COPY_FIELDS.map((k) => [k, src[k]])) as Pick<typeof src, (typeof COPY_FIELDS)[number]>;
  const today = new Date(new Date().toISOString().slice(0, 10));
  const created = await db.listing.create({
    data: {
      ...data,
      // A past move-in date would be wrong on a fresh listing.
      availableFrom: data.availableFrom && data.availableFrom > today ? data.availableFrom : today,
      ownerId: actor.id,
      status: "DRAFT",
      translations: original
        ? { create: { locale: original.locale, title: original.title, description: original.description, paymentTerms: original.paymentTerms, rules: original.rules, isOriginal: true } }
        : undefined,
      amenities: { create: src.amenities.map((a) => ({ amenityId: a.amenityId })) },
    },
    select: { id: true },
  });
  await refreshSortPrices(created.id);
  return { copiedId: created.id };
}

export async function updateListing(actor: Actor, id: string, input: ListingInput) {
  const current = await loadOwned(actor, id);
  const data = normalizeListingInput(input);
  const amenityIds = [...new Set(input.amenityIds)];
  await assertReferences(data, amenityIds);

  // Edits to a live listing go back to moderation; an admin edit does not. A
  // rejected listing stays rejected until the owner submits it, so it passes
  // the same checks as any submission (photo, quota, verified email).
  const requeue = actor.role !== "ADMIN" && current.status === "PUBLISHED";

  await db.$transaction(async (tx) => {
    await tx.listing.update({
      where: { id },
      data: {
        ...data,
        ...(requeue ? { status: "PENDING_REVIEW", submittedAt: new Date(), rejectionReason: null } : {}),
      },
    });
    if (current.originalLocale !== data.originalLocale) {
      await tx.listingTranslation.updateMany({ where: { listingId: id }, data: { isOriginal: false } });
      // A translation that already exists in the new original language is replaced.
      await tx.listingTranslation.deleteMany({ where: { listingId: id, locale: data.originalLocale } });
      await tx.listingTranslation.deleteMany({ where: { listingId: id, locale: current.originalLocale } });
    }
    await tx.listingTranslation.upsert({
      where: { listingId_locale: { listingId: id, locale: data.originalLocale } },
      create: {
        listingId: id,
        locale: data.originalLocale,
        title: input.title,
        description: input.description,
        paymentTerms: input.paymentTerms ?? null,
        rules: input.rules ?? null,
        isOriginal: true,
      },
      update: { title: input.title, description: input.description, paymentTerms: input.paymentTerms ?? null, rules: input.rules ?? null, isOriginal: true, isMachine: false },
    });
    await tx.listingAmenity.deleteMany({ where: { listingId: id } });
    if (amenityIds.length) await tx.listingAmenity.createMany({ data: amenityIds.map((amenityId) => ({ listingId: id, amenityId })) });
    if (actor.role === "ADMIN" && current.ownerId !== actor.id) await audit(actor.id, "listing.edit", "listing", id, undefined, tx);
  });
  await refreshSortPrices(id);
  return { requeued: requeue };
}

/** Owner-written translations in other languages. Empty title+description removes it. */
export async function saveTranslation(
  actor: Actor,
  id: string,
  locale: Locale,
  input: { title?: string; description?: string; paymentTerms?: string },
) {
  const listing = await loadOwned(actor, id);
  if (locale === listing.originalLocale) throw new ServiceError("validation", { locale: "choice" });
  const title = input.title?.trim() ?? "";
  const description = input.description?.trim() ?? "";
  if (!title && !description) {
    await db.listingTranslation.deleteMany({ where: { listingId: id, locale } });
    return;
  }
  const errors: Record<string, string> = {};
  if (title.length < 10) errors.title = title ? "tooShort" : "required";
  if (title.length > 120) errors.title = "tooLong";
  if (description.length < 40) errors.description = description ? "tooShort" : "required";
  if (description.length > 5000) errors.description = "tooLong";
  if (Object.keys(errors).length) throw new ServiceError("validation", errors);
  const paymentTerms = input.paymentTerms?.trim().slice(0, 500) || null;
  await db.listingTranslation.upsert({
    where: { listingId_locale: { listingId: id, locale } },
    create: { listingId: id, locale, title, description, paymentTerms, isOriginal: false, isMachine: false },
    update: { title, description, paymentTerms, isMachine: false },
  });
}

/**
 * Sends a draft (or rejected listing) to moderation. Beyond the free
 * allowance it returns `{ paymentRequired: true, paymentId }` and the listing
 * stays a draft until the payment is confirmed (see server/billing).
 */
export async function submitListing(actor: Actor, id: string): Promise<Settlement> {
  const listing = await loadOwned(actor, id);
  if (!["DRAFT", "REJECTED"].includes(listing.status)) throw new ServiceError("bad_status");
  if (listing._count.images === 0) throw new ServiceError("needs_image");
  await assertEmailVerified(actor);
  await assertQuota(actor, id, listing.feeStatus);
  // Submitting is the owner saying the listing is current.
  return enterReview(actor, id, ["DRAFT", "REJECTED"]);
}

/**
 * Owner-reported availability (available / temporarily unavailable / reserved).
 * Unlike an edit it does not send the listing back to moderation, and it
 * counts as a fresh confirmation.
 */
export async function setListingAvailability(actor: Actor, id: string, availability: Availability) {
  if (!AVAILABILITY.includes(availability)) throw new ServiceError("validation", { availability: "choice" });
  const listing = await loadOwned(actor, id);
  if (!["DRAFT", "PENDING_REVIEW", "PUBLISHED"].includes(listing.status)) throw new ServiceError("bad_status");
  await db.listing.update({ where: { id }, data: { availability, availabilityConfirmedAt: new Date() } });
}

/** "Still available" — refreshes the confirmation date shown on the listing. */
export async function confirmListingAvailability(actor: Actor, id: string) {
  const listing = await loadOwned(actor, id);
  if (listing.status !== "PUBLISHED") throw new ServiceError("bad_status");
  await db.listing.update({ where: { id }, data: { availabilityConfirmedAt: new Date() } });
}

/** A live listing not confirmed (or published) within CONFIRM_STALE_DAYS should be re-confirmed. */
export function needsConfirmation(l: { availabilityConfirmedAt: Date | null; publishedAt: Date | null }, now = new Date()) {
  const last = l.availabilityConfirmedAt ?? l.publishedAt;
  return !last || now.getTime() - last.getTime() > CONFIRM_STALE_DAYS * 86_400_000;
}

export async function markRented(actor: Actor, id: string) {
  const listing = await loadOwned(actor, id);
  if (listing.status !== "PUBLISHED") throw new ServiceError("bad_status");
  await db.listing.update({ where: { id }, data: { status: "RENTED", rentedAt: new Date() } });
  await endFreeFeatured(id);
}

export async function archiveListing(actor: Actor, id: string) {
  const listing = await loadOwned(actor, id);
  if (listing.status === "ARCHIVED") return;
  await db.listing.update({ where: { id }, data: { status: "ARCHIVED" } });
  await endFreeFeatured(id);
}

/**
 * Ends package and admin promotion when a listing leaves the site, so a
 * realtor's featured slot is freed. Paid VIP is left alone: the user bought
 * that time and only a refund takes it back.
 */
async function endFreeFeatured(listingId: string) {
  const now = new Date();
  await db.featuredListing.updateMany({
    where: { listingId, source: { not: "PAID" }, startsAt: { lte: now }, endsAt: { gt: now } },
    data: { endsAt: now },
  });
}

/**
 * Renewal: a live listing gets a fresh expiry; an expired, rented or archived
 * one goes back to moderation so stale inventory is checked before reappearing.
 */
export async function renewListing(actor: Actor, id: string) {
  const listing = await loadOwned(actor, id);
  const settings = await getSettings();
  const now = new Date();
  const live = listing.status === "PUBLISHED" && listing.expiresAt && listing.expiresAt > now;
  if (live) {
    await db.listing.update({ where: { id }, data: { expiresAt: new Date(now.getTime() + settings.listingTtlDays * 86_400_000), availabilityConfirmedAt: now } });
    return { requeued: false, paymentRequired: false as const };
  }
  if (!["PUBLISHED", "RENTED", "ARCHIVED"].includes(listing.status)) throw new ServiceError("bad_status");
  if (listing._count.images === 0) throw new ServiceError("needs_image");
  await assertEmailVerified(actor);
  await assertQuota(actor, id, listing.feeStatus);
  const settled = await enterReview(actor, id, ["PUBLISHED", "RENTED", "ARCHIVED"], { rentedAt: null, availability: "AVAILABLE" });
  return settled.paymentRequired ? { requeued: false, ...settled } : { requeued: true, paymentRequired: false as const };
}

export async function deleteListing(actor: Actor, id: string) {
  await loadOwned(actor, id);
  const images = await db.listingImage.findMany({ where: { listingId: id }, select: { storageKey: true, url: true } });
  await cancelListingPayments(id);
  await db.listing.delete({ where: { id } });
  await removeObjects(images.map((i) => ({ key: i.storageKey, url: i.url })));
  if (actor.role === "ADMIN") await audit(actor.id, "listing.delete", "listing", id);
}

async function removeObjects(objects: { key: string; url: string }[]) {
  const driver = storage();
  await Promise.allSettled(objects.map((o) => driver.remove(o)));
}

// ───────────── images ─────────────

/**
 * New or removed photos change what moderation approved, so a live listing
 * goes back to review, the same as a text edit. Reordering does not.
 */
async function requeueAfterPhotoChange(actor: Actor, listing: { id: string; status: string }) {
  if (actor.role === "ADMIN" || listing.status !== "PUBLISHED") return false;
  const res = await db.listing.updateMany({
    where: { id: listing.id, status: "PUBLISHED" },
    data: { status: "PENDING_REVIEW", submittedAt: new Date(), rejectionReason: null },
  });
  return res.count > 0;
}

export async function addListingImage(actor: Actor, listingId: string, file: { buffer: Buffer; type: string }) {
  const listing = await loadOwned(actor, listingId);
  const count = await db.listingImage.count({ where: { listingId } });
  if (count >= MAX_IMAGES) throw new ServiceError("too_many_images");
  const processed = await processImage(file.buffer, file.type);
  const key = objectKey("listings", listingId);
  const stored = await storage().put(key, processed.buffer, processed.mimeType);
  let image;
  try {
    // Parallel uploads are serialised on the listing row, so the limit holds
    // and each photo gets the next free position.
    image = await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "listings" WHERE "id" = ${listingId} FOR UPDATE`;
      const last = await tx.listingImage.aggregate({ where: { listingId }, _count: { _all: true }, _max: { position: true } });
      if (last._count._all >= MAX_IMAGES) throw new ServiceError("too_many_images");
      return tx.listingImage.create({
        data: {
          listingId,
          storageKey: stored.key,
          url: stored.url,
          width: processed.width,
          height: processed.height,
          sizeBytes: processed.buffer.byteLength,
          mimeType: processed.mimeType,
          position: (last._max.position ?? -1) + 1,
        },
        select: { id: true, url: true, width: true, height: true, position: true },
      });
    });
  } catch (err) {
    await removeObjects([stored]); // never leave an orphaned file behind
    throw err;
  }
  return { image, requeued: await requeueAfterPhotoChange(actor, listing) };
}

export async function removeListingImage(actor: Actor, listingId: string, imageId: string) {
  const listing = await loadOwned(actor, listingId);
  const image = await db.listingImage.findFirst({ where: { id: imageId, listingId } });
  if (!image) throw new ServiceError("not_found");
  // A listing that is live or waiting for review must keep at least one photo.
  if ((listing.status === "PUBLISHED" || listing.status === "PENDING_REVIEW") && listing._count.images <= 1) throw new ServiceError("needs_image");
  await db.$transaction(async (tx) => {
    await tx.listingImage.delete({ where: { id: imageId } });
    const rest = await tx.listingImage.findMany({ where: { listingId }, orderBy: { position: "asc" }, select: { id: true } });
    for (const [i, img] of rest.entries()) await tx.listingImage.update({ where: { id: img.id }, data: { position: i } });
  });
  await removeObjects([{ key: image.storageKey, url: image.url }]);
  return { requeued: await requeueAfterPhotoChange(actor, listing) };
}

export async function reorderListingImages(actor: Actor, listingId: string, orderedIds: string[]) {
  await loadOwned(actor, listingId);
  const images = await db.listingImage.findMany({ where: { listingId }, select: { id: true } });
  const known = new Set(images.map((i) => i.id));
  if (orderedIds.length !== known.size || !orderedIds.every((id) => known.has(id))) throw new ServiceError("validation");
  await db.$transaction(orderedIds.map((id, position) => db.listingImage.update({ where: { id }, data: { position } })));
}

// ───────────── moderation (admin) ─────────────

export async function moderateListing(admin: Actor, id: string, decision: "approve" | "reject", reason?: string) {
  if (admin.role !== "ADMIN") throw new ServiceError("forbidden");
  const listing = await db.listing.findUnique({ where: { id }, select: { status: true, publishedAt: true } });
  if (!listing) throw new ServiceError("not_found");
  const settings = await getSettings();
  const now = new Date();
  await db.$transaction(async (tx) => {
    if (decision === "approve") {
      await tx.listing.update({
        where: { id },
        data: {
          status: "PUBLISHED",
          rejectionReason: null,
          publishedAt: listing.publishedAt ?? now,
          expiresAt: new Date(now.getTime() + settings.listingTtlDays * 86_400_000),
        },
      });
    } else {
      const text = reason?.trim();
      if (!text) throw new ServiceError("validation", { reason: "required" });
      await tx.listing.update({ where: { id }, data: { status: "REJECTED", rejectionReason: text.slice(0, 500) } });
    }
    await audit(admin.id, `listing.${decision}`, "listing", id, { from: listing.status, reason: reason ?? null }, tx);
  });
  await noticeModeration({ kind: "listing", id }, decision, reason, now);
  if (decision === "approve") {
    // Matching every saved search can take a while: done after the response,
    // so the admin never waits. Alerts must never make moderation fail.
    const alert = () => notifySearchMatches(id).then(() => undefined, (err) => console.error("[search alerts]", err));
    try {
      after(alert);
    } catch {
      // Outside a request (scripts, tests): run inline.
      await alert();
    }
  }
}

export async function setListingVerified(admin: Actor, id: string, verified: boolean) {
  if (admin.role !== "ADMIN") throw new ServiceError("forbidden");
  await db.listing.update({ where: { id }, data: { isVerified: verified, verifiedAt: verified ? new Date() : null } });
  await audit(admin.id, verified ? "listing.verify" : "listing.unverify", "listing", id);
}

export async function adminSetListingStatus(admin: Actor, id: string, status: "ARCHIVED" | "RENTED") {
  if (admin.role !== "ADMIN") throw new ServiceError("forbidden");
  await db.listing.update({ where: { id }, data: { status, ...(status === "RENTED" ? { rentedAt: new Date() } : {}) } });
  await audit(admin.id, `listing.${status.toLowerCase()}`, "listing", id);
}

export type ListingEventKind = "VIEW" | "IMPRESSION" | "SAVE" | "CONTACT_REQUEST" | "PHONE_REVEAL" | "WHATSAPP_CLICK";

export async function recordListingEvent(listingId: string, type: ListingEventKind, userId?: string | null) {
  await db.listingEvent.create({ data: { listingId, type, userId: userId ?? null } }).catch(() => undefined);
}

export type ListingUpdateData = Prisma.ListingUpdateInput;
