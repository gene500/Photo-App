"use client";

import { useSyncExternalStore } from "react";

/**
 * The notice for a reached daily limit on a free service. Background lookups (hikes, parking spots) fail silently by
 * design; this is how the one failure the user should hear about reaches the screen, in the server's own words.
 */

let message: string | null = null;
let dismissed = false;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

/** Call with any failed lookup; only a limit refusal is shown. */
export function reportLimit(e: unknown): void {
  const { reason, message: said } = (e ?? {}) as { reason?: unknown; message?: unknown };
  if (reason !== "provider-limit" || typeof said !== "string" || dismissed || said === message) return;
  message = said;
  emit();
}

/** Once dismissed it stays away until the page is loaded again: every further stop would be refused the same way. */
export function dismissLimitNotice(): void {
  dismissed = true;
  message = null;
  emit();
}

export function resetLimitNotice(): void {
  dismissed = false;
  message = null;
  emit();
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

export const useLimitNotice = (): string | null => useSyncExternalStore(subscribe, () => message, () => null);
