import { handle, requireUserId } from "@/server/http";
import { recordSecurityEvent } from "@/server/security-events";
import { revokeAllSessions } from "@/server/users";

/**
 * "Sign out everywhere": invalidates every sign-in token for this user, including the one making the request.
 * Deliberately not rate limited: it is how an owner evicts another session, so nothing that session does may block it,
 * and a successful call ends the caller's own session.
 */
export const DELETE = handle(async () => {
  const userId = await requireUserId();
  await revokeAllSessions(userId);
  void recordSecurityEvent("sessions_revoked", { userId, detail: "sign_out_everywhere" });
  return new Response(null, { status: 204 });
});
