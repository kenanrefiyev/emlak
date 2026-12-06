import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { noticeExpiringAds, pruneExpiredRows } from "@/server/owner-notices";
import { refreshSortPrices } from "@/server/exchange-rates";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** Vercel Cron sends `Authorization: Bearer $CRON_SECRET`; without the secret set, the job is off. */
function authorized(req: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  const given = Buffer.from(req.headers.get("authorization") ?? "");
  const expected = Buffer.from(`Bearer ${secret}`);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** Daily: tells owners about ads expiring soon, removes expired sessions, tokens and rate-limit rows, and catches up price sorting. */
export async function GET(req: Request) {
  if (!authorized(req)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const expiring = await noticeExpiringAds();
  const pruned = await pruneExpiredRows();
  await refreshSortPrices();
  return NextResponse.json({ ok: true, expiring, pruned });
}
