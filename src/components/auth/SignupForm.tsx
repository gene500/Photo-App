"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { safeCallbackPath } from "@/lib/safe-callback";
import { softDisabled } from "@/lib/focus";
import { enableOfflineSaving } from "@/lib/offline-store";
import { btnPrimary, inputClass } from "@/components/ui/styles";
import { api, ApiError } from "@/lib/api-client";
import { GoogleButton } from "./GoogleButton";
import { signInWithCredentials } from "./credentials-login";


/** `formToken` is signed by the server when the page renders (see signup-guard.ts); `website` is a honeypot. */
export function SignupForm({ formToken, google = false, returnTo = null }: { formToken?: string; google?: boolean; returnTo?: string | null }) {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [website, setWebsite] = useState("");
  const [pending, setPending] = useState(false);

  async function submit() {
    if (pending) return;
    setPending(true);
    setError(null);
    try {
      if (!navigator.onLine) throw new Error("You're offline. Connect to the internet to sign up.");
      await api.signup(email, password, { formToken, website });
      // The token made this account and cannot make another: if the form stays on screen it needs a new one.
      const res = await signInWithCredentials(email, password);
      if (!res.ok) {
        router.refresh();
        throw new Error("Account created, but signing in failed. Try logging in.");
      }
      enableOfflineSaving();
      router.push(safeCallbackPath(returnTo) ?? "/trips");
      router.refresh();
    } catch (e) {
      // Re-renders the page on the server, which hands this form a new token; what was typed stays.
      if (e instanceof ApiError && e.reason === "token-used") router.refresh();
      setError(e instanceof Error ? e.message : "Sign up failed");
      setPending(false);
    }
  }

  return (
    <form method="post" onSubmit={(e) => { e.preventDefault(); void submit(); }} className="mx-auto mt-[12vh] w-full max-w-sm space-y-4 rounded-2xl bg-surface p-7 shadow-lg ring-1 ring-border">
      <h1 className="text-2xl font-semibold">Create an account</h1>
      {google && <GoogleButton returnTo={returnTo} />}
      <label className="block">
        <span className="text-sm text-muted">Email</span>
        <input type="email" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)} className={inputClass} />
      </label>
      <label className="block">
        <span className="text-sm text-muted">Password</span>
        <input type="password" autoComplete="new-password" required minLength={8} value={password} onChange={(e) => setPassword(e.target.value)} className={inputClass} />
      </label>
      <p className="text-xs text-muted">At least 8 characters.</p>
      {/* Honeypot: invisible to people and assistive tech, tempting to bots. */}
      <div aria-hidden="true" className="absolute -left-[9999px] h-0 w-0 overflow-hidden">
        <label>
          Website
          <input type="text" name="website" tabIndex={-1} autoComplete="off" value={website} onChange={(e) => setWebsite(e.target.value)} />
        </label>
      </div>
      {error && <p role="alert" className="text-sm text-danger">{error}</p>}
      <button type="submit" {...softDisabled(pending)} className={`${btnPrimary} w-full`}>
        Create account
      </button>
      <p className="text-sm text-muted">
        Have an account? <Link href={safeCallbackPath(returnTo) ? `/login?callbackUrl=${encodeURIComponent(returnTo!)}` : "/login"} className="font-medium text-foreground underline underline-offset-2">Log in</Link>
      </p>
      <p className="text-xs text-muted">
        By creating an account you agree to the <Link href="/terms" className="underline underline-offset-2 touch:inline-block touch:py-2.5">Terms</Link> and <Link href="/privacy" className="underline underline-offset-2 touch:inline-block touch:py-2.5">Privacy Policy</Link>.
      </p>
    </form>
  );
}
