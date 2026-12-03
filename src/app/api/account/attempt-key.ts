import { getServerSession } from "next-auth";
import { authOptions } from "@/server/auth";

/**
 * Limiter key for the password-confirmed account actions: this user's current sign-in. Keyed by user alone, anyone
 * holding a copied session cookie could use up the attempts and stop the owner changing the password. A new sign-in
 * needs the password, so such a visitor cannot make more keys. Tokens from before session ids share the user's key.
 */
export async function accountAttemptKey(userId: string): Promise<string> {
  const session = await getServerSession(authOptions);
  return session?.sessionKey ? `${userId}:${session.sessionKey}` : userId;
}
