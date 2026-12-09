import { inviteAcceptSchema } from "@/lib/validation";
import { handle, HttpError, readJson, requireUserId } from "@/server/http";
import { acceptInvite } from "@/server/invites";
import { clientIp, enforceLimit, ipKey } from "@/server/rate-limit";
import { countBurst, recordSecurityEvent } from "@/server/security-events";

/** Invalid accepts (a wrong, expired or used-up link) from one account or one address in an hour before the owner is told. */
const INVITE_BURST_LIMIT = 10;

/** Joins a trip as an editor, by link token or by the id of an invitation addressed to the account's email. */
export const POST = handle(async (req: Request) => {
  const userId = await requireUserId();
  // A malformed body is refused before it counts. A well-formed one is counted before the lookup, per account and per address, so a token cannot be guessed at speed.
  const input = inviteAcceptSchema.parse(await readJson(req, 4096));
  enforceLimit("invite-accept", userId);
  enforceLimit("invite-accept-ip", ipKey(clientIp(req.headers)));
  try {
    return Response.json(await acceptInvite(userId, input));
  } catch (e) {
    // A token that does not work is the sign of guessing. The address is only a counter key in memory; the note names the account.
    if (e instanceof HttpError && e.status === 404) {
      if (countBurst("invite-invalid-account", userId, INVITE_BURST_LIMIT)) void recordSecurityEvent("invite_accept_burst", { userId, detail: "account" });
      if (countBurst("invite-invalid-address", ipKey(clientIp(req.headers)), INVITE_BURST_LIMIT)) void recordSecurityEvent("invite_accept_burst", { userId, detail: "address" });
    }
    throw e;
  }
});
