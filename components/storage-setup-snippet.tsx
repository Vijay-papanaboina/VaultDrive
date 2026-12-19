"use client";

import { useState } from "react";
import { Copy } from "lucide-react";
import { Button } from "@/components/ui/button";

export function SetupSnippet({ title, value }: { title: string; value: string }) {
  const [copied, setCopied] = useState("");
  const [copyFailed, setCopyFailed] = useState(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(value);
      setCopyFailed(false);
    } catch {
      setCopied("");
      setCopyFailed(true);
    }
  }

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-medium">{title}</h3>
        <Button type="button" variant="outline" size="sm" onClick={copy} aria-label={`Copy ${title}`}>
          <Copy className="size-3.5" /> {copied === value ? "Copied" : "Copy"}
        </Button>
      </div>
      {copyFailed && <p role="status" className="text-xs text-muted-foreground">Clipboard unavailable. Select the text to copy it.</p>}
      <pre className="overflow-x-auto rounded-md bg-muted p-3 font-mono text-xs leading-relaxed"><code>{value}</code></pre>
    </div>
  );
}
