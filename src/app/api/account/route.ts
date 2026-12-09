import { accountPatchSchema, deleteAccountSchema } from "@/lib/validation";
import { enforceLimit } from "@/server/rate-limit";
import { handle, HttpError, readJson, requireUserId } from "@/server/http";
import { deletePhotoFile } from "@/server/photos";
import { enforceSharedLimit } from "@/server/shared-limit";
import { guardPasswordProof } from "@/server/login-guard";
import { getAuthTime } from "@/server/session";
import { ACCOUNT_GONE, deleteAccount, REAUTH_REQUIRED, setDisplayName } from "@/server/users";
import { accountAttemptKey } from "./attempt-key";

/** Permanently deletes the account, its trips, stops and uploaded photos. The password must be confirmed. */
export const DELETE = handle(async (req: Request) => {
  const userId = await requireUserId();
  const proof = deleteAccountSchema.parse(await readJson(req));
  // Counted only once the request is well formed, so junk cannot use up the attempts.
  await enforceSharedLimit("account-delete", await accountAttemptKey(userId));
  const authTime = await getAuthTime();
  const result = await guardPasswordProof(userId, () => deleteAccount(userId, { ...proof, authTime }), (r) => r === null);
  // A concurrent request already deleted it: same outcome as the first delete.
  if (result === ACCOUNT_GONE) return new Response(null, { status: 204 });
  if (result === REAUTH_REQUIRED) return Response.json({ error: "Please sign in again to delete your account", reason: "reauth" }, { status: 403 });
  if (!result) {
    throw new HttpError(403, proof.password === undefined ? "That email address does not match" : "That password is not correct");
  }
  // The size records went with the account, so only the files are left to remove.
  const removed = await Promise.all(result.photoUrls.map((url) => deletePhotoFile(url, { recordGone: true })));
  const failed = removed.filter((ok) => !ok).length;
  if (failed > 0) console.error(`account deletion: ${failed} of ${removed.length} photo files could not be removed`);
  return new Response(null, { status: 204 });
});

/** Saves the display name other members of a shared trip see (empty clears it). */
export const PATCH = handle(async (req: Request) => {
  const userId = await requireUserId();
  enforceLimit("trip-write", userId);
  const { name } = accountPatchSchema.parse(await readJson(req, 1024));
  await setDisplayName(userId, name);
  return Response.json({ name });
});
