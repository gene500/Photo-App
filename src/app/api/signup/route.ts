import { z } from "zod";
import { signupSchema } from "@/lib/validation";
import { handle, HttpError, readJson } from "@/server/http";
import { BREACHED_PASSWORD_MESSAGE, isBreachedPassword } from "@/server/external/pwned-passwords";
import { clientIp, type PolicyName } from "@/server/rate-limit";
import { recordSecurityEvent } from "@/server/security-events";
import { enforceSharedLimit } from "@/server/shared-limit";
import { checkSignupToken, signupTokenRecord } from "@/server/signup-guard";
import { createUser, DuplicateEmailError, isSignupTicketUsed, SignupTokenUsedError } from "@/server/users";

// Bot signals, not part of the account: a hidden field only bots fill in, and the signed page-load timestamp.
const guardSchema = z.object({ website: z.string().max(500).optional(), formToken: z.string().max(200).optional() });

// The form asks the page for a fresh token when it sees this reason.
const tokenUsed = () => Response.json({ error: new SignupTokenUsedError().message, reason: "token-used" }, { status: 400 });

/** The shared limit, telling the owner when it refuses a sign-up (no address or email goes in the note). */
async function signupLimit(name: PolicyName, key: string, detail: "address_limit" | "email_limit"): Promise<void> {
  try {
    await enforceSharedLimit(name, key);
  } catch (e) {
    if (e instanceof HttpError && e.status === 429) void recordSecurityEvent("signup_blocked", { detail });
    throw e;
  }
}

export const POST = handle(async (req: Request) => {
  await signupLimit("signup-ip", clientIp(req.headers), "address_limit");
  const body = await readJson(req);
  const { website, formToken } = guardSchema.parse(body ?? {});
  if (website) {
    // Honeypot: pretend it worked so the bot learns nothing, but create nothing.
    return Response.json({ user: { id: "", email: "" } }, { status: 201 });
  }
  const token = checkSignupToken(formToken);
  if (token === "invalid" || token === "expired") throw new HttpError(400, "Please reload the page and try again");
  if (token === "too-fast") throw new HttpError(400, "That was quick. Please wait a moment and try again");
  // checkSignupToken accepted it, so it is a string.
  const ticket = signupTokenRecord(formToken!);
  // Refused before it costs the email an attempt; createUser settles two requests that get past this together.
  if (await isSignupTicketUsed(ticket)) return tokenUsed();
  const { email, password } = signupSchema.parse(body);
  await signupLimit("signup-email", email, "email_limit");
  // After the local checks and both limits, so a lookup is never spent on a request that would be refused anyway.
  if (await isBreachedPassword(password)) throw new HttpError(400, BREACHED_PASSWORD_MESSAGE);
  try {
    const user = await createUser(email, password, ticket);
    return Response.json({ user }, { status: 201 });
  } catch (e) {
    if (e instanceof SignupTokenUsedError) return tokenUsed();
    if (e instanceof DuplicateEmailError) throw new HttpError(409, e.message);
    throw e;
  }
});
