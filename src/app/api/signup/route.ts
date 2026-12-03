import { z } from "zod";
import { signupSchema } from "@/lib/validation";
import { handle, HttpError, readJson } from "@/server/http";
import { clientIp } from "@/server/rate-limit";
import { enforceSharedLimit } from "@/server/shared-limit";
import { checkSignupToken, signupTokenRecord } from "@/server/signup-guard";
import { createUser, DuplicateEmailError, isSignupTicketUsed, SignupTokenUsedError } from "@/server/users";

// Bot signals, not part of the account: a hidden field only bots fill in, and the signed page-load timestamp.
const guardSchema = z.object({ website: z.string().max(500).optional(), formToken: z.string().max(200).optional() });

// The form asks the page for a fresh token when it sees this reason.
const tokenUsed = () => Response.json({ error: new SignupTokenUsedError().message, reason: "token-used" }, { status: 400 });

export const POST = handle(async (req: Request) => {
  await enforceSharedLimit("signup-ip", clientIp(req.headers));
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
  await enforceSharedLimit("signup-email", email);
  try {
    const user = await createUser(email, password, ticket);
    return Response.json({ user }, { status: 201 });
  } catch (e) {
    if (e instanceof SignupTokenUsedError) return tokenUsed();
    if (e instanceof DuplicateEmailError) throw new HttpError(409, e.message);
    throw e;
  }
});
