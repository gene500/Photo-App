import type { MouseEvent } from "react";
import { FOCUSABLE } from "@/components/ui/Dialog";
import { focusFirst } from "@/lib/focus";
import { SESSION_EXPIRED } from "@/lib/session-expired";
import { loginUrl } from "@/lib/safe-callback";

/** The dismiss button leaves with its banner: focus goes to the nearest control before it (else after it), not to the page. */
function handOffFocus(banner: Element) {
  for (let box = banner.parentElement; box; box = box.parentElement) {
    const near = Array.from(box.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((el) => el.tabIndex >= 0 && !banner.contains(el));
    const isBefore = (el: HTMLElement) => (banner.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_PRECEDING) !== 0;
    if (focusFirst(...near.filter(isBefore).reverse(), ...near.filter((el) => !isBefore(el)))) return;
  }
}

export function ErrorBanner({ message, onDismiss }: { message: string | null; onDismiss: () => void }) {
  if (!message) return null;
  const dismiss = (e: MouseEvent<HTMLButtonElement>) => {
    // Only when the button holds focus: a click that never focused it (Safari) leaves focus where it was.
    const banner = e.currentTarget.closest('[role="alert"]');
    if (banner && document.activeElement === e.currentTarget) handOffFocus(banner);
    onDismiss();
  };
  return (
    <div role="alert" className="anim-rise flex items-start justify-between gap-2 rounded-xl bg-danger-soft px-3 py-2 text-sm text-danger">
      <span>
        {message}
        {message === SESSION_EXPIRED && (
          <>
            {" "}
            {/* The page the person is on comes back after logging in (their unsaved edit does not, so it is worth copying first). */}
            <a href={loginUrl(typeof window === "undefined" ? null : window.location.pathname)} className="font-medium underline">Log in</a>
          </>
        )}
      </span>
      <button type="button" onClick={dismiss} aria-label="Dismiss error" className="-my-1 -mr-1.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full font-semibold hover:bg-hover">
        ×
      </button>
    </div>
  );
}
