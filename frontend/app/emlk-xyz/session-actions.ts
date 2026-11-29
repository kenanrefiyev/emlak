"use server";

import { redirect } from "next/navigation";
import { endSession, startSession } from "@/server/auth/current";
import { authenticate } from "@/server/auth/service";
import { clientIp } from "@/server/request-info";
import { failure } from "@/server/action-utils";
import { formObject } from "@/lib/validation/helpers";
import { ServiceError, type ActionState } from "@/server/errors";

/** Panel login: admin accounts only, into the panel's own session (never the public site's). */
export async function adminLoginAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  try {
    const user = await authenticate(formObject(formData), await clientIp());
    // Same answer as a wrong password, so the page does not reveal which accounts exist.
    if (user.role !== "ADMIN") throw new ServiceError("invalid_credentials");
    await startSession(user.id, "admin");
  } catch (err) {
    return failure(err);
  }
  redirect("/emlk-xyz");
}

export async function adminLogoutAction() {
  await endSession("admin");
  redirect("/emlk-xyz/giris");
}
