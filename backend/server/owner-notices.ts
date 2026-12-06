import "server-only";
import { createTranslator } from "next-intl";
import { db } from "@/server/db";
import { notify } from "@/server/notifications";
import { appUrl, sendMail } from "@/server/mail";
import { loadMessages } from "@/i18n/messages";
import { formatDate } from "@/lib/format";
import { isLocale, type AppLocale } from "@/i18n/routing";
import type { NotificationType, PaymentPurpose } from "@/generated/prisma/client";

/**
 * What owners hear about their own ads and payments: moderation decisions, a
 * confirmed payment and an ad about to expire. Each goes to the in-app
 * notifications and by email, in the owner's language. A notice must never
 * make the operation behind it fail, so every error is swallowed and logged.
 */

export type AdRef = { kind: "listing" | "roommate"; id: string };

const DAY = 86_400_000;
/** An ad is announced as expiring this many days before its end. */
export const EXPIRING_WITHIN_DAYS = 3;

interface Owner {
  id: string;
  email: string;
  locale: AppLocale;
}

interface Ad {
  owner: Owner;
  /** Titles per language, the original marked with `*` (as the notifications page reads them). */
  titles: Record<string, string>;
}

async function loadAd(ref: AdRef): Promise<Ad | null> {
  const ownerSelect = { select: { id: true, email: true, preferredLocale: true, status: true } } as const;
  if (ref.kind === "listing") {
    const l = await db.listing.findUnique({
      where: { id: ref.id },
      select: { owner: ownerSelect, translations: { select: { locale: true, title: true, isOriginal: true } } },
    });
    if (!l || l.owner.status !== "ACTIVE") return null;
    return {
      owner: { id: l.owner.id, email: l.owner.email, locale: localeOf(l.owner.preferredLocale) },
      titles: Object.fromEntries(l.translations.map((t) => [t.isOriginal ? `${t.locale}*` : t.locale, t.title])),
    };
  }
  const r = await db.roommateAd.findUnique({ where: { id: ref.id }, select: { title: true, owner: ownerSelect } });
  if (!r || r.owner.status !== "ACTIVE") return null;
  return { owner: { id: r.owner.id, email: r.owner.email, locale: localeOf(r.owner.preferredLocale) }, titles: { "*": r.title } };
}

function localeOf(value: string): AppLocale {
  return isLocale(value) ? value : "az";
}

function titleIn(titles: Record<string, string>, locale: AppLocale) {
  const entries = Object.entries(titles);
  return titles[locale] ?? titles[`${locale}*`] ?? entries.find(([k]) => k.endsWith("*"))?.[1] ?? entries[0]?.[1] ?? "";
}

async function emailsFor(locale: AppLocale) {
  return createTranslator({ locale, messages: await loadMessages(locale), namespace: "emails" });
}

/** Where the owner manages the ad (to fix it, renew it). */
function manageHref(ref: AdRef) {
  return ref.kind === "listing" ? `/dashboard/listings/${ref.id}/edit` : `/account/roommates/${ref.id}/edit`;
}

function publicHref(ref: AdRef) {
  return ref.kind === "listing" ? `/listings/${ref.id}` : `/roommates/${ref.id}`;
}

function listHref(ref: AdRef) {
  return ref.kind === "listing" ? "/dashboard/listings" : "/account/roommates";
}

async function deliver(
  owner: Owner,
  type: NotificationType,
  href: string,
  dedupeKey: string,
  data: Record<string, string | Record<string, string>>,
  mail: (t: Awaited<ReturnType<typeof emailsFor>>, link: string) => { subject: string; text: string },
) {
  await notify(owner.id, type, href, dedupeKey, data);
  const t = await emailsFor(owner.locale);
  await sendMail({ to: owner.email, ...mail(t, appUrl(`/${owner.locale}${href}`)) });
}

function swallow(what: string) {
  return (err: unknown) => console.error(`[owner-notice] ${what}`, err);
}

/** After moderation. `at` identifies the decision, so a re-review is announced again. */
export async function noticeModeration(ref: AdRef, decision: "approve" | "reject", reason: string | undefined, at: Date) {
  await (async () => {
    const ad = await loadAd(ref);
    if (!ad) return;
    const title = titleIn(ad.titles, ad.owner.locale);
    const key = `${ref.kind}:${ref.id}:${at.getTime()}`;
    if (decision === "approve") {
      await deliver(ad.owner, "AD_APPROVED", publicHref(ref), `approved:${key}`, { titles: ad.titles }, (t, link) => ({
        subject: t("adApprovedSubject"),
        text: t("adApprovedBody", { title, link }),
      }));
    } else {
      const why = (reason ?? "").trim().slice(0, 500);
      await deliver(ad.owner, "AD_REJECTED", manageHref(ref), `rejected:${key}`, { titles: ad.titles, reason: why }, (t, link) => ({
        subject: t("adRejectedSubject"),
        text: t("adRejectedBody", { title, reason: why, link }),
      }));
    }
  })().catch(swallow(`moderation ${ref.kind} ${ref.id}`));
}

/** After a payment is marked paid. */
export async function noticePaymentConfirmed(payment: { id: string; userId: string; purpose: PaymentPurpose; listingId: string | null }) {
  await (async () => {
    const user = await db.user.findUnique({ where: { id: payment.userId }, select: { id: true, email: true, preferredLocale: true, status: true } });
    if (!user || user.status !== "ACTIVE") return;
    const owner = { id: user.id, email: user.email, locale: localeOf(user.preferredLocale) };
    const titles = payment.listingId ? ((await loadAd({ kind: "listing", id: payment.listingId }))?.titles ?? {}) : {};
    const title = titleIn(titles, owner.locale);
    const purpose = payment.purpose === "VIP" ? "vip" : "fee";
    await deliver(owner, "PAYMENT_CONFIRMED", `/dashboard/payments/${payment.id}`, `paid:${payment.id}`, { titles, purpose }, (t, link) => ({
      subject: t("paymentSubject"),
      text: t(purpose === "vip" ? "paymentVipBody" : "paymentFeeBody", { title, link }),
    }));
  })().catch(swallow(`payment ${payment.id}`));
}

/**
 * Announces published ads whose end falls within the next few days, once per
 * ad and end date (renewing moves the date, so the next end is announced too).
 * Run daily; returns how many owners were told.
 */
export async function noticeExpiringAds(now = new Date()) {
  const until = new Date(now.getTime() + EXPIRING_WITHIN_DAYS * DAY);
  const window = { status: "PUBLISHED" as const, expiresAt: { gt: now, lte: until } };
  const [listings, roommates] = await Promise.all([
    db.listing.findMany({ where: window, select: { id: true, expiresAt: true }, take: 2000 }),
    db.roommateAd.findMany({ where: window, select: { id: true, expiresAt: true }, take: 2000 }),
  ]);
  const due: { ref: AdRef; expiresAt: Date }[] = [
    ...listings.map((l) => ({ ref: { kind: "listing" as const, id: l.id }, expiresAt: l.expiresAt! })),
    ...roommates.map((r) => ({ ref: { kind: "roommate" as const, id: r.id }, expiresAt: r.expiresAt! })),
  ];
  let sent = 0;
  for (const { ref, expiresAt } of due) {
    const dedupeKey = `expiring:${ref.kind}:${ref.id}:${expiresAt.toISOString().slice(0, 10)}`;
    // Already announced for this end date: skip before sending the email again.
    if (await db.notification.findFirst({ where: { dedupeKey }, select: { id: true } })) continue;
    const ok = await (async () => {
      const ad = await loadAd(ref);
      if (!ad) return false;
      const title = titleIn(ad.titles, ad.owner.locale);
      const date = expiresAt.toISOString();
      const day = formatDate(expiresAt, ad.owner.locale);
      await deliver(ad.owner, "AD_EXPIRING", listHref(ref), dedupeKey, { titles: ad.titles, date }, (t, link) => ({
        subject: t("adExpiringSubject"),
        text: t("adExpiringBody", { title, date: day, link }),
      }));
      return true;
    })().catch((err) => {
      swallow(`expiring ${ref.kind} ${ref.id}`)(err);
      return false;
    });
    if (ok) sent++;
  }
  return sent;
}

/** Removes rows nothing reads any more: ended sessions, spent auth tokens, old rate-limit hits. */
export async function pruneExpiredRows(now = new Date()) {
  const [sessions, tokens, hits] = await Promise.all([
    db.session.deleteMany({ where: { expiresAt: { lt: now } } }),
    db.authToken.deleteMany({ where: { expiresAt: { lt: new Date(now.getTime() - DAY) } } }),
    db.rateLimitHit.deleteMany({ where: { createdAt: { lt: new Date(now.getTime() - DAY) } } }),
  ]);
  return { sessions: sessions.count, authTokens: tokens.count, rateLimitHits: hits.count };
}
