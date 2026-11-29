import "server-only";
import { cache } from "react";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import type { Role } from "@/generated/prisma/client";
import { ADMIN_COOKIE, createSessionRecord, deleteSessionByToken, findSessionUser, SESSION_COOKIE, type SessionUser } from "./sessions";
import { userAgent } from "@/server/request-info";
import type { AppLocale } from "@/i18n/routing";

type SessionKind = "site" | "admin";
const cookieOf = (kind: SessionKind) => (kind === "admin" ? ADMIN_COOKIE : SESSION_COOKIE);

/**
 * The signed-in visitor of the public site. Admin accounts are never returned
 * here: the admin works only inside the panel (see getAdminUser).
 */
export const getCurrentUser = cache(async (): Promise<SessionUser | null> => {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  if (!token) return null;
  const user = await findSessionUser(token);
  return user && user.role !== "ADMIN" ? user : null;
});

/** The admin signed in to the panel, from the panel's own session cookie. */
export const getAdminUser = cache(async (): Promise<SessionUser | null> => {
  const token = (await cookies()).get(ADMIN_COOKIE)?.value;
  if (!token) return null;
  const user = await findSessionUser(token);
  return user?.role === "ADMIN" ? user : null;
});

export async function startSession(userId: string, kind: SessionKind = "site") {
  const { token, expiresAt } = await createSessionRecord(userId, await userAgent());
  (await cookies()).set(cookieOf(kind), token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    expires: expiresAt,
  });
}

export async function endSession(kind: SessionKind = "site") {
  const jar = await cookies();
  const token = jar.get(cookieOf(kind))?.value;
  if (token) await deleteSessionByToken(token);
  jar.delete(cookieOf(kind));
}

export async function currentSessionToken() {
  return (await cookies()).get(SESSION_COOKIE)?.value;
}

/** Only same-site relative paths are accepted as post-login destinations. */
export function safeNext(next: unknown, fallback: string): string {
  if (typeof next !== "string") return fallback;
  if (!next.startsWith("/") || next.startsWith("//") || next.startsWith("/\\")) return fallback;
  if (/[\r\n]/.test(next)) return fallback;
  return next;
}

export async function requireUser(locale: AppLocale, next?: string): Promise<SessionUser> {
  const user = await getCurrentUser();
  if (!user) {
    const qs = next ? `?next=${encodeURIComponent(safeNext(next, `/${locale}/account`))}` : "";
    redirect(`/${locale}/login${qs}`);
  }
  return user;
}

export async function requireRole(locale: AppLocale, roles: Role[], next?: string) {
  const user = await requireUser(locale, next);
  if (!roles.includes(user.role)) redirect(`/${locale}/account`);
  return user;
}

export async function requireAdmin(): Promise<SessionUser> {
  const user = await getAdminUser();
  if (!user) redirect("/emlk-xyz/giris");
  return user;
}

/** For server actions: returns the user or null without redirecting. */
export async function actionUser() {
  return getCurrentUser();
}
