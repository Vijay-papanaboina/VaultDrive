"use client";

import { sessionFetch } from "@/lib/session-fetch";
import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { storageApiPath } from "@/lib/storage-paths";

export function SourceNameForm({ sourceId, name, onSaved }: {
  sourceId: string;
  name: string;
  onSaved?: () => void;
}) {
  const router = useRouter();
  const [value, setValue] = useState(name);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    setSaving(true);
    setError("");
    try {
      const response = await sessionFetch(storageApiPath(sourceId, "name"), {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: value }),
      });
      if (!response.ok) {
        setError(response.status === 400 || response.status === 409
          ? await response.text() : "Could not save the source name. Try again.");
        return;
      }
      const result = await response.json();
      setValue(result.name);
      setSaved(true);
      router.refresh();
      onSaved?.();
    } catch {
      setError("Could not save the source name. Try again.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={submit} className="space-y-2">
      <label className="block text-sm font-medium" htmlFor={`name-${sourceId}`}>Source name</label>
      <div className="flex flex-wrap gap-2">
        <Input id={`name-${sourceId}`} value={value} required disabled={saving} aria-invalid={Boolean(error)}
          className="min-w-40 flex-1" onChange={event => {
            setValue(event.target.value);
            setError("");
            setSaved(false);
          }} />
        <Button type="submit" disabled={saving || !value.trim() || value.trim() === name}>
          {saving ? "Saving…" : "Save name"}
        </Button>
      </div>
      {error ? <p role="alert" className="text-sm text-red-400">{error}</p>
        : <p role="status" className="text-xs text-muted-foreground">
            {saved ? "Name saved." : "Choose a unique name for this account, up to 80 characters."}
          </p>}
    </form>
  );
}
