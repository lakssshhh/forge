"use client";

import { useState } from "react";
import {
  ExternalLinkIcon,
  RefreshCcwIcon,
} from "lucide-react";

import { Fragment } from "@/generated/prisma";
import { Button } from "@/components/ui/button";
import { Hint } from "@/components/hint";

interface Props {
  data: Fragment;
}

export function FragmentWeb({ data }: Props) {
  const [copied, setCopied] = useState(false);
  const [iframeKey, setIframeKey] = useState(0);

  const refresh = () => {
    setIframeKey((k) => k + 1);
  };

  const copyUrl = async () => {
    if (!data.sandboxUrl) return;

    await navigator.clipboard.writeText(data.sandboxUrl);
    setCopied(true);

    setTimeout(() => {
      setCopied(false);
    }, 2000);
  };

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <div className="flex items-center gap-2 border-b bg-sidebar p-2">
        <Hint text="Refresh">
          <Button
            size="icon"
            variant="outline"
            onClick={refresh}
          >
            <RefreshCcwIcon className="h-4 w-4" />
          </Button>
        </Hint>

        <Hint text={copied ? "Copied!" : "Copy URL"}>
          <Button
            variant="outline"
            className="flex-1 justify-start overflow-hidden"
            disabled={!data.sandboxUrl}
            onClick={copyUrl}
          >
            <span className="truncate">
              {data.sandboxUrl || "No sandbox URL"}
            </span>
          </Button>
        </Hint>

        <Hint text="Open in new tab">
          <Button
            size="icon"
            variant="outline"
            disabled={!data.sandboxUrl}
            onClick={() => window.open(data.sandboxUrl, "_blank")}
          >
            <ExternalLinkIcon className="h-4 w-4" />
          </Button>
        </Hint>
      </div>

      <div className="flex-1 overflow-hidden">
        {data.sandboxUrl ? (
          <iframe
            key={iframeKey}
            src={data.sandboxUrl}
            title="Sandbox Preview"
            className="h-full w-full border-0"
            sandbox="allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-same-origin allow-scripts allow-downloads"
          />
        ) : (
          <div className="flex h-full items-center justify-center text-muted-foreground">
            No sandbox available.
          </div>
        )}
      </div>
    </div>
  );
}