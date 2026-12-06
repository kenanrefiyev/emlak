import "server-only";
import { db } from "@/server/db";
import { ServiceError } from "@/server/errors";
import { mailConfigured } from "@/server/mail";

/**
 * Publishing and contacting people need a confirmed email, so nobody can post
 * or write under someone else's address. Drafts stay open to everyone.
 * Enforced only while email is actually delivered: without SMTP nobody could
 * confirm, and the site would lock every new user out.
 */
export async function assertEmailVerified(actor: { id: string; role: string }) {
  if (actor.role === "ADMIN" || !mailConfigured()) return;
  const user = await db.user.findUnique({ where: { id: actor.id }, select: { emailVerifiedAt: true } });
  if (!user?.emailVerifiedAt) throw new ServiceError("email_unverified");
}
