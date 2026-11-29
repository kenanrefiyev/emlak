import { notFound } from "next/navigation";
import { getTranslations, setRequestLocale } from "next-intl/server";
import { CheckCircle2, Clock, Crown, FileText, Info, XCircle } from "lucide-react";
import { Link } from "@/i18n/navigation";
import type { AppLocale } from "@/i18n/routing";
import { requireUser } from "@/server/auth/current";
import { paymentForUser, paymentReference } from "@/server/billing";
import { onlinePaymentsEnabled } from "@/server/payments/provider";
import { pickTranslation } from "@/server/listings/queries";
import { getSettings } from "@/server/settings";
import { formatDate } from "@/lib/format";
import { formatMoney } from "@/lib/money";
import { OpButton } from "@/components/account/op-button";
import { cancelPaymentAction } from "@/app/[locale]/dashboard/actions";

type Props = { params: Promise<{ locale: AppLocale; id: string }> };

/**
 * One payment, as its payer sees it. While no online provider is connected the
 * page says so plainly and shows the admin's payment instructions; the
 * payment only becomes "paid" when an admin confirms the money arrived.
 */
export default async function PaymentPage({ params }: Props) {
  const { locale, id } = await params;
  setRequestLocale(locale);
  const user = await requireUser(locale);
  const p = await paymentForUser(user, id);
  if (!p) notFound();
  const [m, settings] = await Promise.all([getTranslations({ locale, namespace: "market" }), getSettings()]);
  const title = p.listing ? pickTranslation(p.listing.translations, locale)?.title : null;
  const pending = p.status === "PENDING";
  const purpose = p.purpose === "VIP" ? m("payment.purposeVIP", { count: p.vipDays ?? settings.vipDays }) : m("payment.purposeLISTING_FEE");
  const StatusIcon = p.status === "PAID" ? CheckCircle2 : pending ? Clock : XCircle;
  const tone = p.status === "PAID" ? "bg-ok-soft text-ok" : pending ? "bg-warn-soft text-warn" : "bg-gray text-ink-2";
  const online = onlinePaymentsEnabled();

  return (
    <div className="max-w-3xl">
      <Link href="/dashboard/subscription" className="text-sm font-semibold text-brand hover:underline">
        ← {m("payment.back")}
      </Link>
      <div className="mt-4 flex flex-wrap items-center gap-3">
        <h1 className="t-h2">{m("payment.title")}</h1>
        <span className={`tag ${tone}`}>
          <StatusIcon className="size-3.5" aria-hidden />
          {m(`payment.status${p.status}`)}
        </span>
      </div>

      <section className="mt-6 overflow-hidden rounded-2xl border border-line">
        <div className={`flex items-center gap-4 px-5 py-5 sm:px-6 ${p.purpose === "VIP" ? "bg-vip-soft" : "bg-mist"}`}>
          <span className={`grid size-12 shrink-0 place-items-center rounded-xl text-white ${p.purpose === "VIP" ? "flag-vip" : "bg-brand"}`} aria-hidden>
            {p.purpose === "VIP" ? <Crown className="size-5" /> : <FileText className="size-5" />}
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-sm text-ink-2">{purpose}</p>
            {title && p.listing && (
              <Link href={`/dashboard/listings/${p.listing.id}/edit?step=review`} className="block truncate font-semibold hover:text-brand">
                {title}
              </Link>
            )}
          </div>
          <p className="t-price shrink-0 text-2xl sm:text-3xl">{formatMoney(p.amount, p.currency, locale)}</p>
        </div>
        <dl className="grid gap-x-6 gap-y-4 px-5 py-5 text-sm sm:grid-cols-3 sm:px-6">
          <div>
            <dt className="text-ink-2">{m("payment.reference")}</dt>
            <dd className="mt-0.5 font-mono text-base font-semibold tracking-wide">{paymentReference(p.id)}</dd>
          </div>
          <div>
            <dt className="text-ink-2">{m("payment.created")}</dt>
            <dd className="mt-0.5 font-semibold">{formatDate(p.createdAt, locale)}</dd>
          </div>
          <div>
            <dt className="text-ink-2">{m("payment.amount")}</dt>
            <dd className="mt-0.5 font-semibold">{formatMoney(p.amount, p.currency, locale)}</dd>
          </div>
        </dl>
      </section>

      {p.status === "PAID" && (
        <p role="status" className="mt-6 flex items-start gap-2 rounded-xl bg-ok-soft px-4 py-3 text-sm font-medium text-ok">
          <CheckCircle2 className="mt-0.5 size-4 shrink-0" aria-hidden />
          <span>
            {m("payment.paidOn", { date: formatDate(p.paidAt ?? p.updatedAt, locale) })}
            {p.featured && p.featured.endsAt > new Date() && <> {m("payment.vipActive", { date: formatDate(p.featured.endsAt, locale) })}</>}
          </span>
        </p>
      )}

      {pending && (
        <section aria-labelledby="how-h" className="mt-8">
          <h2 id="how-h" className="t-h3">
            {m("payment.howTitle")}
          </h2>
          {!online && (
            <p className="mt-3 flex items-start gap-2 text-sm leading-relaxed text-ink-2">
              <Info className="mt-0.5 size-4 shrink-0 text-brand" aria-hidden />
              {m("payment.manualNote")}
            </p>
          )}
          <div className="mt-4 rounded-2xl border border-line p-5 sm:p-6">
            {settings.paymentInstructions ? (
              <p className="text-[0.9375rem] leading-relaxed whitespace-pre-line">{settings.paymentInstructions}</p>
            ) : (
              <p className="text-[0.9375rem] text-ink-2">
                {m("payment.noInstructions")}{" "}
                <Link href="/contact" className="font-semibold text-brand hover:underline">
                  {m("payment.contactUs")}
                </Link>
              </p>
            )}
            <p className="mt-4 border-t border-line pt-4 text-sm text-ink-2">
              {m("payment.referenceHint")} <strong className="font-mono text-ink">{paymentReference(p.id)}</strong>
            </p>
          </div>
          {p.purpose === "LISTING_FEE" && <p className="mt-3 text-sm text-ink-3">{m("payment.waiting")}</p>}
          <div className="mt-6 flex flex-wrap gap-2">
            <OpButton action={cancelPaymentAction} id={p.id} op="cancel" label={m("payment.cancel")} confirm={m("payment.confirmCancel")} variant="outline" />
          </div>
        </section>
      )}
    </div>
  );
}
