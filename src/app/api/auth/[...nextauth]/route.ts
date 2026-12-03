import { NextRequest } from "next/server";
import NextAuth from "next-auth";
import { authOptions } from "@/server/auth";
import { authGetRefusal, guardAuthPost, sanitizeAuthRequest } from "@/server/login-guard";

const handler = NextAuth(authOptions);

// NextAuth reads `req.nextUrl`, so a request rebuilt by sanitizeAuthRequest is wrapped again.
const clean = async (req: NextRequest, segments: string[]) => {
  const out = await sanitizeAuthRequest(req, segments);
  return out === req ? req : new NextRequest(out);
};

type Context = { params: Promise<{ nextauth: string[] }> };

// The checks get `params.nextauth` because that, not the URL, is what NextAuth acts on.
// Values NextAuth would answer a 500 to (a bad callbackUrl or error code) are cleaned up before it sees them.
export async function GET(req: NextRequest, ctx: Context) {
  const { nextauth } = await ctx.params;
  return authGetRefusal(req, nextauth) ?? handler(await clean(req, nextauth), ctx);
}

// POSTs (sign-in, sign-out) pass the cross-site check and the login throttles first; client log posts stop there.
export async function POST(req: NextRequest, ctx: Context) {
  const { nextauth } = await ctx.params;
  return (await guardAuthPost(req, nextauth)) ?? handler(await clean(req, nextauth), ctx);
}
