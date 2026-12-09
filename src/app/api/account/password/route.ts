import { changePasswordSchema } from "@/lib/validation";
import { BREACHED_PASSWORD_MESSAGE, isBreachedPassword } from "@/server/external/pwned-passwords";
import { handle, HttpError, readJson, requireUserId } from "@/server/http";
import { guardPasswordProof } from "@/server/login-guard";
import { recordSecurityEvent } from "@/server/security-events";
import { enforceSharedLimit } from "@/server/shared-limit";
import { changePassword } from "@/server/users";
import { accountAttemptKey } from "../attempt-key";

/** Changes the password after checking the current one. Every session ends, so the caller signs in again. */
export const POST = handle(async (req: Request) => {
  const userId = await requireUserId();
  const { currentPassword, newPassword } = changePasswordSchema.parse(await readJson(req));
  // Counted only once the request is well formed, so junk cannot use up the attempts.
  await enforceSharedLimit("password-change", await accountAttemptKey(userId));
  if (await isBreachedPassword(newPassword)) throw new HttpError(400, BREACHED_PASSWORD_MESSAGE);
  const result = await guardPasswordProof(userId, () => changePassword(userId, currentPassword, newPassword), (r) => !r);
  if (result === "conflict") throw new HttpError(409, "Your password was just changed somewhere else. Try again.");
  if (!result) {
    throw new HttpError(403, "That password is not correct");
  }
  void recordSecurityEvent("sessions_revoked", { userId, detail: "password_changed" });
  return new Response(null, { status: 204 });
});
