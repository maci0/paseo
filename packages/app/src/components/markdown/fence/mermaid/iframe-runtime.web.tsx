import { useCallback, useEffect, useRef, useState } from "react";
import type { DiagramColorScheme, MermaidRenderRequest } from "./render-model";
import { parseMermaidRuntimeMessage, type MermaidRuntimeRenderMessage } from "./runtime/messages";
import { MermaidRuntimeRequestDriver } from "./runtime/request-driver";
import { mermaidRuntimeFileName } from "./runtime/html.gen";

export interface MermaidRenderedMessage {
  revision: number;
  source: string;
  colorScheme: DiagramColorScheme;
  height: number;
  width: number;
}

interface MermaidIframeRuntimeProps {
  request: MermaidRenderRequest | null;
  onRendered: (message: MermaidRenderedMessage) => void;
  onRenderFailed: (revision: number) => void;
}

/** Sandboxed Mermaid renderer. Sizing and gestures belong to the surrounding viewport. */
export function MermaidIframeRuntime({
  request,
  onRendered,
  onRenderFailed,
}: MermaidIframeRuntimeProps) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [runtimeHtml, setRuntimeHtml] = useState<string | null>();
  const driverRef = useRef<MermaidRuntimeRequestDriver | null>(null);
  driverRef.current ??= new MermaidRuntimeRequestDriver();

  const sendRequest = useCallback((current: MermaidRenderRequest | null) => {
    const target = iframeRef.current?.contentWindow;
    if (!current || !target) return;
    const message: MermaidRuntimeRenderMessage = {
      type: "render",
      revision: current.revision,
      source: current.source,
      colorScheme: current.colorScheme,
      interactive: false,
    };
    target.postMessage(message, "*");
  }, []);

  useEffect(() => {
    sendRequest(driverRef.current?.update(request) ?? null);
  }, [request, sendRequest]);

  useEffect(() => {
    let mounted = true;
    async function loadRuntime() {
      try {
        const html = await loadMermaidRuntimeHtml();
        if (mounted) setRuntimeHtml(html);
      } catch {
        if (mounted) setRuntimeHtml(null);
      }
    }
    void loadRuntime();
    return () => {
      mounted = false;
    };
  }, []);

  useEffect(() => {
    if (runtimeHtml === null && request) onRenderFailed(request.revision);
  }, [runtimeHtml, request, onRenderFailed]);

  useEffect(() => {
    function receiveMessage(event: MessageEvent): void {
      if (event.source !== iframeRef.current?.contentWindow) return;
      const message = parseMermaidRuntimeMessage(event.data);
      if (!message) return;
      if (message.type === "bridgeReady") {
        sendRequest(driverRef.current?.ready() ?? null);
        return;
      }
      if (message.type === "renderError") {
        onRenderFailed(message.revision);
        sendRequest(driverRef.current?.settled(message.revision, false) ?? null);
        return;
      }
      onRendered(message);
      sendRequest(driverRef.current?.settled(message.revision, true) ?? null);
    }
    window.addEventListener("message", receiveMessage);
    return () => window.removeEventListener("message", receiveMessage);
  }, [onRenderFailed, onRendered, sendRequest]);

  if (!runtimeHtml) return null;

  // `inert` (not just tabIndex) because the Modal focus trap focuses descendants
  // programmatically; a focused iframe swallows every keystroke, including Escape.
  return (
    <iframe
      ref={iframeRef}
      title=""
      aria-hidden
      inert
      sandbox="allow-scripts"
      srcDoc={runtimeHtml}
      tabIndex={-1}
      style={iframeStyle}
    />
  );
}

// Served as a static file (see build-runtime.mjs): Metro's web export does not
// code-split dynamic imports, so importing html.gen here put the 3.4 MB
// runtime string in the entry bundle every visitor downloads. Every diagram on
// screen shares one request. The filename is content-hashed by the build, so
// web-ui.ts serves it `immutable` and repeat visits pay zero bytes instead of
// revalidating 3.4 MB (952 KB gzip, measured) before painting anything.
let runtimeHtmlPromise: Promise<string> | null = null;

export function loadMermaidRuntimeHtml(): Promise<string> {
  runtimeHtmlPromise ??= (async () => {
    const res = await fetch(`/${mermaidRuntimeFileName}`, {
      credentials: "same-origin",
    });
    if (!res.ok) throw new Error(`mermaid runtime ${res.status}`);
    return res.text();
  })();
  return runtimeHtmlPromise;
}

/** Test-only: drop the cached runtime so a test can observe a fresh fetch. */
export function resetMermaidRuntimeHtmlForTest(): void {
  runtimeHtmlPromise = null;
}

const iframeStyle: React.CSSProperties = {
  display: "block",
  width: "100%",
  height: "100%",
  border: 0,
  pointerEvents: "none",
  background: "transparent",
};
