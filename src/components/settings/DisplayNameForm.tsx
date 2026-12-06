"use client";

import { useId, useState } from "react";
import { btnSecondary, inputClass } from "@/components/ui/styles";
import { api } from "@/lib/api-client";
import { collabError } from "@/lib/collab-errors";
import { softDisabled } from "@/lib/focus";
import { MAX_DISPLAY_NAME } from "@/lib/validation";

/** The optional name other people on a shared trip see next to the email address. */
export function DisplayNameForm({ initialName, email }: { initialName: string | null; email: string | null }) {
  const id = useId();
  const [name, setName] = useState(initialName ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const fallback = email?.split("@")[0] ?? "";

  async function save() {
    if (busy) return;
    const trimmed = name.trim();
    setNote("");
    if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(trimmed)) {
      setError("The name cannot contain control characters.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const saved = await api.setDisplayName(trimmed);
      setName(saved.name ?? "");
      // A repeat gets a changed string, or it is not read out again.
      setNote((prev) => { const text = saved.name ? "Name saved." : "Name cleared."; return prev === text ? `${text} ` : text; });
    } catch (e) {
      setError(collabError(e, "Couldn't save the name"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form noValidate onSubmit={(e) => { e.preventDefault(); void save(); }} className="space-y-2">
      <label htmlFor={id} className="block text-sm font-medium">Your name</label>
      <div className="flex flex-wrap items-center gap-2">
        <input
          id={id}
          type="text"
          autoComplete="name"
          maxLength={MAX_DISPLAY_NAME}
          value={name}
          aria-invalid={error ? true : undefined}
          aria-describedby={`${id}-help${error ? ` ${id}-err` : ""}`}
          onChange={(e) => { setName(e.target.value); setError(null); }}
          className={`${inputClass} !mt-0 max-w-xs flex-1`}
        />
        <button type="submit" {...softDisabled(busy)} className={btnSecondary}>Save name</button>
      </div>
      <p id={`${id}-help`} className="text-xs text-muted">
        Optional. Other people on a trip you share can see your name and email address. If you leave it empty they see the part of your email before the @{fallback ? ` (${fallback})` : ""}.
      </p>
      {error && <p id={`${id}-err`} role="alert" className="text-sm text-danger">{error}</p>}
      <p role="status" className="text-sm text-muted">{note}</p>
    </form>
  );
}
