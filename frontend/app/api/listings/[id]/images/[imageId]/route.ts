import { NextResponse } from "next/server";
import { getCurrentUser } from "@/server/auth/current";
import { removeListingImage } from "@/server/listings/service";
import { ServiceError } from "@/server/errors";
import { sameOrigin } from "@/server/same-origin";

export async function DELETE(req: Request, ctx: { params: Promise<{ id: string; imageId: string }> }) {
  if (!sameOrigin(req)) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { id, imageId } = await ctx.params;
  try {
    const { requeued } = await removeListingImage(user, id, imageId);
    return NextResponse.json({ ok: true, requeued });
  } catch (err) {
    if (err instanceof ServiceError) {
      return NextResponse.json({ error: err.code }, { status: err.code === "forbidden" ? 403 : err.code === "not_found" ? 404 : 400 });
    }
    console.error("[image delete]", err);
    return NextResponse.json({ error: "generic" }, { status: 500 });
  }
}
