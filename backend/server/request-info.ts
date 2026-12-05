import "server-only";
import { headers } from "next/headers";

export async function clientIp(): Promise<string> {
  const h = await headers();
  // Prefer headers the hosting proxy sets itself. In X-Forwarded-For the first
  // entry is client-supplied (spoofable); the last is added by our own proxy.
  const vercel = h.get("x-vercel-forwarded-for")?.split(",")[0]?.trim();
  const forwarded = h.get("x-forwarded-for")?.split(",").pop()?.trim();
  return vercel || h.get("x-real-ip") || forwarded || "local";
}

export async function userAgent(): Promise<string | null> {
  return (await headers()).get("user-agent")?.slice(0, 300) ?? null;
}
