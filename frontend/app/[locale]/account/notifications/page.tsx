import { getTranslations, setRequestLocale } from "next-intl/server";
import { Bell, BadgeCheck, CheckCircle2, Clock, CreditCard, Inbox, Search, XCircle } from "lucide-react";
import type { NotificationType } from "@/generated/prisma/client";
import { Link } from "@/i18n/navigation";
import type { AppLocale } from "@/i18n/routing";
import { requireUser } from "@/server/auth/current";
import { markNotificationsRead, notificationsFor } from "@/server/notifications";
import { formatDate } from "@/lib/format";
import { EmptyState } from "@/components/site/section";

type Data = { name?: string; search?: string; titles?: Record<string, string>; reason?: string; date?: string; purpose?: "fee" | "vip" };

/** Picks the reader's language, then the original (keys marked with *), then anything. */
function titleFor(titles: Record<string, string> | undefined, locale: AppLocale) {
  if (!titles) return "";
  const entries = Object.entries(titles);
  return titles[locale] ?? titles[`${locale}*`] ?? entries.find(([k]) => k.endsWith("*"))?.[1] ?? entries[0]?.[1] ?? "";
}

export default async function NotificationsPage({ params }: { params: Promise<{ locale: AppLocale }> }) {
  const { locale } = await params;
  setRequestLocale(locale);
  const user = await requireUser(locale);
  const t = await getTranslations({ locale, namespace: "notifications" });
  const items = await notificationsFor(user.id);
  // Shown as unread this once, then marked read (same pattern as /account/requests).
  await markNotificationsRead(user.id);

  const icon: Record<NotificationType, typeof Bell> = {
    INQUIRY_RECEIVED: Inbox,
    INQUIRY_ACCEPTED: CheckCircle2,
    INQUIRY_DECLINED: XCircle,
    SEARCH_MATCH: Search,
    AD_APPROVED: BadgeCheck,
    AD_REJECTED: XCircle,
    AD_EXPIRING: Clock,
    PAYMENT_CONFIRMED: CreditCard,
  };
  const muted = new Set<NotificationType>(["INQUIRY_DECLINED", "AD_REJECTED"]);

  return (
    <div>
      <h1 className="t-h2">{t("title")}</h1>
      <p className="mt-1 mb-6 text-sm text-ink-2">{t("lead")}</p>
      {items.length === 0 ? (
        <EmptyState icon={<Bell className="size-8" aria-hidden />} title={t("emptyTitle")} body={t("emptyBody")}>
          <Link href="/account/searches" className="btn btn-outline">
            {t("manageSearches")}
          </Link>
        </EmptyState>
      ) : (
        <ul className="divide-y divide-line">
          {items.map((n) => {
            const d = (n.data ?? {}) as Data;
            const Icon = icon[n.type];
            const title = titleFor(d.titles, locale);
            const name = d.name ?? "";
            const text = {
              SEARCH_MATCH: () => t("searchMatch", { search: d.search ?? "", title }),
              INQUIRY_RECEIVED: () => t("inquiryReceived", { name, title }),
              INQUIRY_ACCEPTED: () => t("inquiryAccepted", { name, title }),
              INQUIRY_DECLINED: () => t("inquiryDeclined", { name, title }),
              AD_APPROVED: () => t("adApproved", { title }),
              AD_REJECTED: () => t("adRejected", { title, reason: d.reason ?? "" }),
              AD_EXPIRING: () => t("adExpiring", { title, date: d.date ? formatDate(new Date(d.date), locale) : "" }),
              PAYMENT_CONFIRMED: () => t(d.purpose === "vip" ? "paymentVip" : "paymentFee", { title }),
            }[n.type]();
            return (
              <li key={n.id}>
                <Link href={n.href} className="flex items-start gap-3 rounded-lg px-2 py-3.5 hover:bg-mist">
                  <Icon className={`mt-0.5 size-5 shrink-0 ${muted.has(n.type) ? "text-ink-3" : "text-brand"}`} aria-hidden />
                  <span className="min-w-0 flex-1">
                    <span className={`block text-[0.9375rem] ${n.readAt ? "" : "font-semibold"}`}>{text}</span>
                    <span className="text-xs text-ink-3">{formatDate(n.createdAt, locale)}</span>
                  </span>
                  {!n.readAt && (
                    <span className="tag shrink-0 bg-brand-soft text-brand">{t("new")}</span>
                  )}
                </Link>
              </li>
            );
          })}
        </ul>
      )}
      <p className="mt-6 hint">{t("channelNote")}</p>
    </div>
  );
}
