import type { Prisma } from "@/generated/prisma/client";
import { requireAdmin } from "@/server/auth/current";
import { db } from "@/server/db";
import { paymentReference } from "@/server/billing";
import { onlinePaymentsEnabled } from "@/server/payments/provider";
import { AdminPage, Panel, ROLE_AZ, StatusPill, Table, Tabs, fmtDate } from "@/components/admin/ui";
import { OpButton } from "@/components/account/op-button";
import { paymentAction } from "@/app/emlk-xyz/actions";
import { PAYMENT_PURPOSES, PAYMENT_STATUSES } from "@/lib/domain";

export const metadata = { title: "Ödənişlər" };

const PER = 30;
const STATUS_AZ: Record<string, string> = { PENDING: "Gözlənilir", PAID: "Ödənilib", FAILED: "Uğursuz", CANCELLED: "Ləğv edilib", REFUNDED: "Qaytarılıb" };
const PURPOSE_AZ: Record<string, string> = { LISTING_FEE: "Elan dərci", VIP: "VIP" };

type SP = Promise<{ status?: string; purpose?: string; q?: string; page?: string }>;

/**
 * Every charge in one place. "Ödənildi" is the admin's statement that the money
 * arrived (checked against the bank statement by the payment reference); it is
 * audited and immediately activates what was bought.
 */
export default async function AdminPayments({ searchParams }: { searchParams: SP }) {
  await requireAdmin();
  const sp = await searchParams;
  const status = (PAYMENT_STATUSES as readonly string[]).includes(sp.status ?? "") ? sp.status! : sp.q ? "ALL" : "PENDING";
  const purpose = (PAYMENT_PURPOSES as readonly string[]).includes(sp.purpose ?? "") ? sp.purpose : undefined;
  const q = sp.q?.trim().slice(0, 80);
  const page = Math.max(1, Number(sp.page) || 1);
  const ref = q?.toUpperCase().match(/^YV-([A-Z0-9]{8})$/)?.[1]?.toLowerCase();
  const where: Prisma.PaymentWhereInput = {
    ...(status !== "ALL" ? { status: status as never } : {}),
    ...(purpose ? { purpose: purpose as never } : {}),
    ...(q
      ? {
          OR: [
            { id: q },
            ...(ref ? [{ id: { endsWith: ref } }] : []),
            { listingId: q },
            { user: { email: { contains: q, mode: "insensitive" as const } } },
            { providerRef: q },
          ],
        }
      : {}),
  };
  const [counts, total, rows, sums] = await Promise.all([
    db.payment.groupBy({ by: ["status"], _count: { _all: true } }),
    db.payment.count({ where }),
    db.payment.findMany({
      where,
      orderBy: { createdAt: status === "PENDING" ? "asc" : "desc" },
      skip: (page - 1) * PER,
      take: PER,
      include: {
        user: { select: { name: true, email: true, role: true } },
        confirmedBy: { select: { name: true } },
        listing: { select: { id: true, status: true, translations: { where: { isOriginal: true }, select: { title: true } } } },
        featured: { select: { startsAt: true, endsAt: true } },
      },
    }),
    db.payment.groupBy({ by: ["purpose"], where: { status: "PAID" }, _sum: { amount: true } }),
  ]);
  const countOf = (s: string) => counts.find((c) => c.status === s)?._count._all ?? 0;
  const pages = Math.max(1, Math.ceil(total / PER));
  const link = (over: Record<string, string | undefined>) => {
    const p = new URLSearchParams();
    const merged = { status, purpose, q, ...over };
    for (const [k, v] of Object.entries(merged)) if (v) p.set(k, v);
    return `/emlk-xyz/odenisler?${p}`;
  };
  const paidSum = (p: string) => sums.find((s) => s.purpose === p)?._sum.amount ?? 0;

  return (
    <AdminPage
      title="Ödənişlər"
      lead={
        onlinePaymentsEnabled()
          ? "Onlayn ödənişlər provayderin təsdiqi ilə avtomatik «Ödənilib» olur. Əl ilə təsdiq yalnız bank çıxarışında ödəniş görünəndə edilməlidir."
          : "Onlayn ödəniş qoşulmayıb. İstifadəçi rekvizitlərlə ödəyir və ödəniş kodunu (YV-…) təyinatda yazır. Pul daxil olduqdan sonra «Ödənildi» düyməsini basın — elan avtomatik yoxlamaya göndərilir, VIP isə dərhal başlayır."
      }
    >
      <section className="grid gap-4 sm:grid-cols-3">
        <div className="panel !p-5">
          <p className="text-sm text-ink-2">Gözləyən ödənişlər</p>
          <p className="t-h3 mt-1 tabular-nums">{countOf("PENDING")}</p>
        </div>
        <div className="panel !p-5">
          <p className="text-sm text-ink-2">Dərc haqlarından gəlir</p>
          <p className="t-h3 mt-1 tabular-nums">{paidSum("LISTING_FEE")} ₼</p>
        </div>
        <div className="panel !p-5">
          <p className="text-sm text-ink-2">VIP-dən gəlir</p>
          <p className="t-h3 mt-1 tabular-nums">{paidSum("VIP")} ₼</p>
        </div>
      </section>

      <div className="flex flex-wrap items-center justify-between gap-4">
        <Tabs
          active={status}
          items={[
            ...PAYMENT_STATUSES.map((s) => ({ key: s, href: link({ status: s, page: undefined }), label: STATUS_AZ[s]!, count: countOf(s) })),
            { key: "ALL", href: link({ status: "ALL", page: undefined }), label: "Hamısı" },
          ]}
        />
        <form className="flex flex-wrap gap-2" action="/emlk-xyz/odenisler">
          <input type="hidden" name="status" value={status} />
          <label htmlFor="pp" className="sr-only">
            Təyinat
          </label>
          <select id="pp" name="purpose" defaultValue={purpose ?? ""} className="field !min-h-11 w-40">
            <option value="">Bütün təyinatlar</option>
            {PAYMENT_PURPOSES.map((p) => (
              <option key={p} value={p}>
                {PURPOSE_AZ[p]}
              </option>
            ))}
          </select>
          <label htmlFor="pq" className="sr-only">
            Axtarış
          </label>
          <input id="pq" name="q" defaultValue={q} placeholder="Ödəniş kodu, e-poçt və ya elan ID" className="field !min-h-11 w-72" />
          <button className="btn btn-primary btn-sm !min-h-11">Axtar</button>
        </form>
      </div>

      <Panel>
        <Table head={["Ödəniş", "Ödəyən", "Təyinat", "Status", "Tarix", "Əməliyyatlar"]} empty={rows.length === 0}>
          {rows.map((p) => (
            <tr key={p.id}>
              <td>
                <p className="font-mono font-semibold">{paymentReference(p.id)}</p>
                <p className="t-price text-lg">{p.amount} ₼</p>
                <p className="text-xs text-ink-3">{p.provider === "manual" ? "Əl ilə təsdiq" : `${p.provider} · ${p.providerRef ?? ""}`}</p>
              </td>
              <td>
                <p className="font-medium">{p.user.name}</p>
                <p className="text-ink-2">{p.user.email}</p>
                <p className="text-xs text-ink-3">{ROLE_AZ[p.user.role]}</p>
              </td>
              <td className="max-w-64">
                <p className="font-medium">
                  {PURPOSE_AZ[p.purpose]}
                  {p.purpose === "VIP" && p.vipDays ? ` · ${p.vipDays} gün` : ""}
                </p>
                {p.listing ? (
                  <a href={`/emlk-xyz/elanlar?q=${p.listing.id}`} className="line-clamp-2 text-ink-2 hover:text-brand">
                    {p.listing.translations[0]?.title ?? p.listing.id}
                  </a>
                ) : (
                  <p className="text-ink-3">Elan silinib</p>
                )}
                {p.featured && (
                  <p className="text-xs text-ink-3">
                    VIP: {fmtDate(p.featured.startsAt)} — {fmtDate(p.featured.endsAt)}
                  </p>
                )}
              </td>
              <td>
                <StatusPill status={p.status === "PAID" ? "ACTIVE" : p.status === "PENDING" ? "PENDING" : p.status === "FAILED" ? "REJECTED" : p.status} label={STATUS_AZ[p.status]} />
                {p.note && <p className="mt-1 max-w-48 text-xs text-ink-2">{p.note}</p>}
                {p.confirmedBy && <p className="mt-1 text-xs text-ink-3">{p.confirmedBy.name}</p>}
              </td>
              <td className="whitespace-nowrap text-ink-2">
                <p>{fmtDate(p.createdAt)}</p>
                {p.paidAt && <p className="text-xs text-ok">Ödənilib: {fmtDate(p.paidAt)}</p>}
              </td>
              <td>
                <div className="flex max-w-xs flex-wrap gap-1.5">
                  {p.status === "PENDING" && (
                    <>
                      <OpButton action={paymentAction} id={p.id} op="paid" label="Ödənildi" variant="primary" confirm={`${paymentReference(p.id)} — ${p.amount} ₼ daxil olub? Təsdiqdən sonra alınan xidmət dərhal aktivləşir.`} />
                      <OpButton action={paymentAction} id={p.id} op="failed" label="Uğursuz" prompt="Səbəb (istəyə bağlı):" />
                      <OpButton action={paymentAction} id={p.id} op="cancelled" label="Ləğv et" prompt="Səbəb (istəyə bağlı):" />
                    </>
                  )}
                  {p.status === "PAID" && (
                    <OpButton
                      action={paymentAction}
                      id={p.id}
                      op="refunded"
                      label="Geri qaytarıldı"
                      variant="danger"
                      prompt={p.purpose === "VIP" ? "Qaytarma səbəbi (VIP dərhal bitəcək):" : "Qaytarma səbəbi (elan arxivə göndəriləcək):"}
                    />
                  )}
                </div>
              </td>
            </tr>
          ))}
        </Table>
        {pages > 1 && (
          <nav aria-label="Səhifələr" className="mt-6 flex flex-wrap gap-2">
            {Array.from({ length: pages }, (_, i) => i + 1).map((n) => (
              <a key={n} href={link({ page: String(n) })} aria-current={n === page ? "page" : undefined} className="grid size-10 place-items-center rounded-full border border-line text-sm aria-[current=page]:bg-brand aria-[current=page]:text-white">
                {n}
              </a>
            ))}
          </nav>
        )}
      </Panel>
    </AdminPage>
  );
}
