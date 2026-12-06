import "server-only";
import { db } from "@/server/db";
import { ServiceError } from "@/server/errors";
import { audit } from "@/server/audit";
import { getSettings, type Settings } from "@/server/settings";
import { activeSubscription } from "@/server/agents";
import { noticePaymentConfirmed } from "@/server/owner-notices";
import type { Actor } from "@/server/listings/service";
import type { ListingFeeStatus, Prisma } from "@/generated/prisma/client";

/**
 * Listing publication fees and VIP promotion.
 *
 * Rules (all amounts and limits come from admin settings, never from code or
 * the client):
 *  - every account gets `freeListingLimit` free publications (lifetime);
 *  - after that, each new listing costs `agentListingFeeAzn` (realtors) or
 *    `ownerListingFeeAzn` (everyone else) before it goes to moderation;
 *  - a realtor's active package covers listings up to its listing limit;
 *  - a listing is charged once: re-submitting after a rejection or renewing
 *    it never charges again.
 *
 * Enforcement lives in `settlePublication`, which runs inside the submit
 * transaction with the listing row locked. The free counter is consumed with
 * a conditional UPDATE, so two parallel submissions cannot both take the
 * last free slot.
 */

const DAY = 86_400_000;
const SETTLED: ListingFeeStatus[] = ["FREE", "PACKAGE", "PAID"];
const LIVE = ["PENDING_REVIEW", "PUBLISHED"] as const;

export const listingFeeFor = (role: string, s: Settings) => (role === "AGENT" ? s.agentListingFeeAzn : s.ownerListingFeeAzn);

export interface Allowance {
  limit: number;
  used: number;
  remaining: number;
  /** Fee for one listing beyond the free allowance, in AZN. */
  fee: number;
  /** Realtor package coverage, when one is active. */
  package: { name: string; limit: number; used: number; endsAt: Date | null } | null;
}

export async function allowanceOf(actor: Actor, settings?: Settings): Promise<Allowance> {
  const s = settings ?? (await getSettings());
  const [user, sub] = await Promise.all([
    db.user.findUnique({ where: { id: actor.id }, select: { freeListingsUsed: true } }),
    actor.role === "AGENT" ? activeSubscription(actor.id) : Promise.resolve(null),
  ]);
  const used = user?.freeListingsUsed ?? 0;
  const pkgUsed = sub ? await db.listing.count({ where: { ownerId: actor.id, feeStatus: "PACKAGE", status: { in: [...LIVE] } } }) : 0;
  return {
    limit: s.freeListingLimit,
    used,
    remaining: Math.max(0, s.freeListingLimit - used),
    fee: listingFeeFor(actor.role, s),
    package: sub ? { name: sub.package.nameAz, limit: sub.package.listingLimit, used: pkgUsed, endsAt: sub.endsAt } : null,
  };
}

export type PublicationQuote =
  | { kind: "exempt" } // admins
  | { kind: "settled"; status: ListingFeeStatus } // already free / paid / covered
  | { kind: "package" }
  | { kind: "free"; remaining: number; limit: number }
  | { kind: "fee"; amount: number; currency: "AZN"; limit: number; pendingPaymentId: string | null };

/**
 * What submitting this listing will cost, for the review step. Informational
 * only: the authoritative decision is made again in `settlePublication`.
 */
export async function publicationQuote(actor: Actor, listingId: string): Promise<PublicationQuote> {
  if (actor.role === "ADMIN") return { kind: "exempt" };
  const listing = await db.listing.findFirst({ where: { id: listingId, ownerId: actor.id }, select: { feeStatus: true } });
  if (!listing) throw new ServiceError("not_found");
  if (listing.feeStatus && SETTLED.includes(listing.feeStatus)) return { kind: "settled", status: listing.feeStatus };
  const settings = await getSettings();
  const a = await allowanceOf(actor, settings);
  if (a.package && a.package.used < a.package.limit) return { kind: "package" };
  if (a.remaining > 0) return { kind: "free", remaining: a.remaining, limit: a.limit };
  if (a.fee <= 0) return { kind: "free", remaining: 0, limit: a.limit };
  const pending = await db.payment.findFirst({ where: { listingId, purpose: "LISTING_FEE", status: "PENDING" }, select: { id: true } });
  return { kind: "fee", amount: a.fee, currency: "AZN", limit: a.limit, pendingPaymentId: pending?.id ?? null };
}

export type Settlement = { paymentRequired: false } | { paymentRequired: true; paymentId: string; amount: number };

/**
 * Decides and records how a listing's publication is paid for. Must run in the
 * transaction that moves the listing to review, after the listing row was
 * locked (`lockListing`).
 */
export async function settlePublication(tx: Prisma.TransactionClient, actor: Actor, listing: { id: string; feeStatus: ListingFeeStatus | null }): Promise<Settlement> {
  if (actor.role === "ADMIN") return { paymentRequired: false };
  if (listing.feeStatus && SETTLED.includes(listing.feeStatus)) return { paymentRequired: false };
  const s = await getSettings();
  const setFee = (feeStatus: ListingFeeStatus) => tx.listing.update({ where: { id: listing.id }, data: { feeStatus } });

  if (actor.role === "AGENT") {
    const sub = await tx.subscription.findFirst({
      where: { userId: actor.id, status: "ACTIVE", endsAt: { gt: new Date() } },
      include: { package: { select: { listingLimit: true } } },
      orderBy: { endsAt: "desc" },
    });
    if (sub) {
      const covered = await tx.listing.count({ where: { ownerId: actor.id, feeStatus: "PACKAGE", status: { in: [...LIVE] } } });
      if (covered < sub.package.listingLimit) {
        await setFee("PACKAGE");
        return { paymentRequired: false };
      }
    }
  }

  // Atomic: only succeeds while the counter is below the limit.
  const took = await tx.$executeRaw`UPDATE "users" SET "free_listings_used" = "free_listings_used" + 1 WHERE "id" = ${actor.id} AND "free_listings_used" < ${s.freeListingLimit}`;
  const fee = listingFeeFor(actor.role, s);
  if (took === 1 || fee <= 0) {
    await setFee("FREE");
    return { paymentRequired: false };
  }

  const existing = await tx.payment.findFirst({ where: { listingId: listing.id, purpose: "LISTING_FEE", status: "PENDING" }, select: { id: true, amount: true } });
  const payment = existing ?? (await tx.payment.create({ data: { userId: actor.id, listingId: listing.id, purpose: "LISTING_FEE", amount: fee, currency: "AZN" }, select: { id: true, amount: true } }));
  await setFee("UNPAID");
  return { paymentRequired: true, paymentId: payment.id, amount: payment.amount };
}

/** Row lock so concurrent submits of one listing are serialized. */
export async function lockListing(tx: Prisma.TransactionClient, id: string) {
  await tx.$queryRaw`SELECT "id" FROM "listings" WHERE "id" = ${id} FOR UPDATE`;
}

// ───────────── VIP ─────────────

/** The end of the listing's current (or already queued) VIP time, if any. */
async function vipEndOf(tx: Prisma.TransactionClient, listingId: string, now: Date) {
  const last = await tx.featuredListing.findFirst({ where: { listingId, endsAt: { gt: now } }, orderBy: { endsAt: "desc" }, select: { endsAt: true } });
  return last?.endsAt ?? null;
}

/**
 * Starts a VIP purchase for one of the actor's live listings. Buying while
 * VIP is active extends it. Returns the (possibly already open) payment.
 */
export async function requestVip(actor: Actor, listingId: string) {
  if (actor.role === "ADMIN") throw new ServiceError("forbidden");
  const s = await getSettings();
  if (!s.vipEnabled) throw new ServiceError("vip_disabled");
  const now = new Date();
  const listing = await db.listing.findFirst({ where: { id: listingId, ownerId: actor.id, status: "PUBLISHED", expiresAt: { gt: now } }, select: { id: true } });
  if (!listing) throw new ServiceError("vip_not_live");
  return db.$transaction(async (tx) => {
    await lockListing(tx, listingId);
    const open = await tx.payment.findFirst({ where: { listingId, purpose: "VIP", status: "PENDING" }, select: { id: true } });
    if (open) return open;
    return tx.payment.create({ data: { userId: actor.id, listingId, purpose: "VIP", amount: s.vipPriceAzn, vipDays: s.vipDays, currency: "AZN" }, select: { id: true } });
  });
}

// ───────────── payment lifecycle ─────────────

type Confirmation = { adminId: string; note?: string } | { provider: string; providerRef: string };

/**
 * The only way a payment becomes PAID. Called by an admin after checking the
 * money arrived, or by a provider webhook after verifying its signature.
 * Idempotent: confirming a paid payment again changes nothing.
 */
export async function markPaymentPaid(paymentId: string, by: Confirmation) {
  let newlyPaid = false;
  const result = await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "payments" WHERE "id" = ${paymentId} FOR UPDATE`;
    const p = await tx.payment.findUnique({ where: { id: paymentId } });
    if (!p) throw new ServiceError("not_found");
    if (p.status === "PAID") return p;
    if (p.status !== "PENDING") throw new ServiceError("bad_status");
    const now = new Date();
    const updated = await tx.payment.update({
      where: { id: paymentId },
      data: {
        status: "PAID",
        paidAt: now,
        ...("adminId" in by ? { confirmedById: by.adminId, note: by.note?.slice(0, 300) || p.note } : { provider: by.provider, providerRef: by.providerRef }),
      },
    });
    if (p.listingId && p.purpose === "LISTING_FEE") {
      const l = await tx.listing.findUnique({ where: { id: p.listingId }, select: { status: true, _count: { select: { images: true } } } });
      if (l) {
        // Paid listings go straight to moderation if they were waiting for the payment.
        const toReview = (l.status === "DRAFT" || l.status === "REJECTED") && l._count.images > 0;
        await tx.listing.update({
          where: { id: p.listingId },
          data: { feeStatus: "PAID", ...(toReview ? { status: "PENDING_REVIEW", submittedAt: now, rejectionReason: null, availabilityConfirmedAt: now } : {}) },
        });
      }
    }
    if (p.listingId && p.purpose === "VIP") {
      const start = (await vipEndOf(tx, p.listingId, now)) ?? now;
      const days = p.vipDays ?? (await getSettings()).vipDays;
      await tx.featuredListing.create({
        data: { listingId: p.listingId, source: "PAID", startsAt: start, endsAt: new Date(start.getTime() + days * DAY), createdById: p.userId, paymentId: p.id },
      });
    }
    await audit("adminId" in by ? by.adminId : null, "payment.paid", "payment", paymentId, { purpose: p.purpose, amount: p.amount, listingId: p.listingId }, tx);
    newlyPaid = true;
    return updated;
  });
  // Told once, after the commit; a repeated confirmation (provider retry) stays silent.
  if (newlyPaid) await noticePaymentConfirmed(result);
  return result;
}

/** Admin: mark a payment failed, cancelled or refunded. A refund also takes back what it bought. */
export async function adminSetPaymentStatus(admin: Actor, paymentId: string, status: "FAILED" | "CANCELLED" | "REFUNDED", note: string) {
  if (admin.role !== "ADMIN") throw new ServiceError("forbidden");
  await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "payments" WHERE "id" = ${paymentId} FOR UPDATE`;
    const p = await tx.payment.findUnique({ where: { id: paymentId } });
    if (!p) throw new ServiceError("not_found");
    if (status === "REFUNDED" ? p.status !== "PAID" : p.status !== "PENDING") throw new ServiceError("bad_status");
    await tx.payment.update({ where: { id: paymentId }, data: { status, note: note.trim().slice(0, 300) || p.note, confirmedById: admin.id } });
    const now = new Date();
    if (status === "REFUNDED" && p.listingId && p.purpose === "VIP") {
      // A period still queued behind another one is collapsed to zero length, never left ending before it starts.
      await tx.featuredListing.updateMany({ where: { paymentId, startsAt: { lte: now }, endsAt: { gt: now } }, data: { endsAt: now } });
      await tx.featuredListing.updateMany({ where: { paymentId, startsAt: { gt: now } }, data: { startsAt: now, endsAt: now } });
    }
    if (status === "REFUNDED" && p.listingId && p.purpose === "LISTING_FEE") {
      // The listing is no longer paid for: it leaves the public site until paid again.
      await tx.listing.updateMany({ where: { id: p.listingId, feeStatus: "PAID" }, data: { feeStatus: "UNPAID", status: "ARCHIVED" } });
    }
    await audit(admin.id, `payment.${status.toLowerCase()}`, "payment", paymentId, { note: note.trim().slice(0, 200) || null }, tx);
  });
}

/** The payer can withdraw a payment that has not been paid. */
export async function cancelOwnPayment(actor: Actor, paymentId: string) {
  const res = await db.payment.updateMany({ where: { id: paymentId, userId: actor.id, status: "PENDING" }, data: { status: "CANCELLED" } });
  if (res.count === 0) throw new ServiceError("not_found");
}

/** Open payments for a listing are withdrawn when the listing goes away. */
export async function cancelListingPayments(listingId: string) {
  await db.payment.updateMany({ where: { listingId, status: "PENDING" }, data: { status: "CANCELLED", note: "listing deleted" } });
}

/** A payment as its payer sees it; null for someone else's. */
export async function paymentForUser(actor: Actor, paymentId: string) {
  if (!/^[a-z0-9]{10,40}$/.test(paymentId)) return null;
  const p = await db.payment.findUnique({
    where: { id: paymentId },
    include: {
      listing: { select: { id: true, status: true, translations: { select: { locale: true, title: true, isOriginal: true } } } },
      featured: { select: { startsAt: true, endsAt: true } },
    },
  });
  if (!p || (p.userId !== actor.id && actor.role !== "ADMIN")) return null;
  return p;
}

export async function paymentHistory(userId: string, take = 20) {
  return db.payment.findMany({
    where: { userId },
    orderBy: { createdAt: "desc" },
    take,
    include: { listing: { select: { id: true, translations: { select: { locale: true, title: true, isOriginal: true } } } }, featured: { select: { endsAt: true } } },
  });
}

/** Reference shown to the payer for an offline transfer: short, unambiguous, tied to the payment. */
export const paymentReference = (id: string) => `YV-${id.slice(-8).toUpperCase()}`;
