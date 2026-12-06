import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { InviteAccept } from "@/components/invite/InviteAccept";
import { loginUrl } from "@/lib/safe-callback";
import { getCurrentUserId } from "@/server/session";

// Never cached, and the link's token (it is in the address) is kept out of search engines and out of Referer headers.
export const dynamic = "force-dynamic";
export const metadata: Metadata = {
  title: "Join a trip · Photo Op Planner",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

/**
 * The page an invite link opens. It needs a signed-in account (signed-out visitors log in and come straight back here).
 * It looks nothing up: the server tells nobody anything about a trip before they accept, so the token is only sent, in a
 * POST, when the person presses "Join this trip".
 */
export default async function InvitePage({ params }: PageProps<"/invite/[token]">) {
  const { token } = await params;
  if (!(await getCurrentUserId())) redirect(loginUrl(`/invite/${encodeURIComponent(token)}`));
  return <InviteAccept token={token} />;
}
