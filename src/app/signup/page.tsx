import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { SignupForm } from "@/components/auth/SignupForm";
import { ClearOfflineCopies } from "@/components/offline/ClearOfflineCopies";
import { safeCallbackPath } from "@/lib/safe-callback";
import { googleConfigured } from "@/server/auth";
import { getCurrentUserId } from "@/server/session";
import { issueSignupToken } from "@/server/signup-guard";

export const metadata: Metadata = { title: "Sign up · Photo Op Planner" };

export default async function SignupPage({ searchParams }: PageProps<"/signup">) {
  const { callbackUrl } = await searchParams;
  const returnTo = safeCallbackPath(callbackUrl);
  if (await getCurrentUserId()) redirect(returnTo ?? "/trips");
  return <main className="px-4"><ClearOfflineCopies /><SignupForm formToken={issueSignupToken()} google={googleConfigured()} returnTo={returnTo} /></main>;
}
