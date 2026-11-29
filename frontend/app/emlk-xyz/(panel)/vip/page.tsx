import Link from "next/link";
import { requireAdmin } from "@/server/auth/current";
import { db } from "@/server/db";
import { AdminPage, Panel, Table, fmtDate } from "@/components/admin/ui";
import { FeatureForm } from "@/components/admin/admin-forms";
import { OpButton } from "@/components/account/op-button";
import { subscriptionAction } from "@/app/emlk-xyz/actions";
import { getSettings } from "@/server/settings";

export const metadata = { title: "VIP elanlar" };

export default async function AdminFeatured() {
  await requireAdmin();
  const now = new Date();
  const settings = await getSettings();
  const rows = await db.featuredListing.findMany({
    where: { endsAt: { gt: now } },
    orderBy: { endsAt: "asc" },
    include: {
      listing: { select: { id: true, status: true, translations: { where: { isOriginal: true }, select: { title: true } }, owner: { select: { name: true, role: true } } } },
      payment: { select: { amount: true } },
      createdBy: { select: { name: true } },
    },
  });
  return (
    <AdminPage
      title="VIP elanlar"
      lead="VIP elanlar standart sıralamada axtarışın ən yuxarısında və ana səhifənin VIP blokunda göstərilir. Müddət bitəndə elan avtomatik adi sıraya qayıdır. Yalnız dərc olunmuş elan VIP edilə bilər."
    >
      <Panel title="VIP tənzimləmələri">
        <div className="flex flex-wrap items-center gap-x-8 gap-y-2 text-[0.9375rem]">
          <p>
            Satış: <strong className={settings.vipEnabled ? "text-ok" : "text-danger"}>{settings.vipEnabled ? "aktiv" : "dayandırılıb"}</strong>
          </p>
          <p>
            Qiymət: <strong>{settings.vipPriceAzn} ₼</strong>
          </p>
          <p>
            Müddət: <strong>{settings.vipDays} gün</strong>
          </p>
          <Link href="/emlk-xyz/tenzimlemeler" className="font-semibold text-brand hover:underline">
            Dəyiş →
          </Link>
          <Link href="/emlk-xyz/odenisler?purpose=VIP" className="font-semibold text-brand hover:underline">
            VIP ödənişləri →
          </Link>
        </div>
      </Panel>
      <Panel title="Elanı VIP et (admin tərəfindən, ödənişsiz)">
        <FeatureForm />
      </Panel>
      <Panel title="Aktiv VIP elanlar">
        <Table head={["Elan", "Mənbə", "Müddət", "Əməliyyatlar"]} empty={rows.length === 0}>
          {rows.map((f) => (
            <tr key={f.id}>
              <td>
                <a href={`/az/listings/${f.listing.id}`} target="_blank" rel="noreferrer" className="font-semibold hover:text-brand">
                  {f.listing.translations[0]?.title}
                </a>
                <p className="text-ink-2">{f.listing.owner.name}</p>
              </td>
              <td>
                {f.source === "SUBSCRIPTION" ? "Makler paketi" : f.source === "PAID" ? `Ödənişli${f.payment ? ` · ${f.payment.amount} ₼` : ""}` : `Admin${f.createdBy ? ` (${f.createdBy.name})` : ""}`}
                <p className="text-xs text-ink-3">{f.listing.owner.role === "AGENT" ? "Makler" : "Fərdi sahibkar"}</p>
              </td>
              <td className="text-ink-2">
                {fmtDate(f.startsAt)} — {fmtDate(f.endsAt)}
                {f.startsAt > now && <p className="text-xs text-warn">Növbədə: cari VIP bitəndən sonra başlayır</p>}
              </td>
              <td>
                <OpButton action={subscriptionAction} id={f.id} op="endFeatured" label="VIP-i bitir" variant="danger" confirm="VIP indi bitirilsin?" />
              </td>
            </tr>
          ))}
        </Table>
      </Panel>
    </AdminPage>
  );
}
