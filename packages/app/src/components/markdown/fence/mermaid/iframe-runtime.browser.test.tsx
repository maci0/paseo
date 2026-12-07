import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MermaidIframeRuntime, resetMermaidRuntimeHtmlForTest } from "./iframe-runtime.web";

vi.stubGlobal("React", React);

const RUNTIME_HTML = "<!doctype html><html><body>runtime</body></html>";
const FAILED_REQUEST = { revision: 1, source: "graph TD\n A --> B", colorScheme: "light" as const };

function stubFetchOk() {
  const fetchMock = vi.fn(async () => ({
    ok: true,
    status: 200,
    text: async () => RUNTIME_HTML,
  }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("MermaidIframeRuntime runtime fetch", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    resetMermaidRuntimeHtmlForTest();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.render(null));
    container.remove();
    vi.unstubAllGlobals();
  });

  it("fetches the hashed mermaid runtime once for concurrent diagrams", async () => {
    const fetchMock = stubFetchOk();
    const onRendered = vi.fn();
    const onRenderFailed = vi.fn();

    await act(async () => {
      root.render(
        <>
          <MermaidIframeRuntime
            request={null}
            onRendered={onRendered}
            onRenderFailed={onRenderFailed}
          />
          <MermaidIframeRuntime
            request={null}
            onRendered={onRendered}
            onRenderFailed={onRenderFailed}
          />
        </>,
      );
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith("/mermaid-runtime-df62ba4d40af467a.html", {
      credentials: "same-origin",
    });
    const frames = container.querySelectorAll("iframe");
    expect(frames).toHaveLength(2);
    for (const frame of frames) {
      expect(frame.getAttribute("srcdoc")).toBe(RUNTIME_HTML);
    }
  });

  it("reuses the cached runtime for a diagram mounted after the first loaded", async () => {
    const fetchMock = stubFetchOk();
    const onRendered = vi.fn();
    const onRenderFailed = vi.fn();

    await act(async () => {
      root.render(
        <MermaidIframeRuntime
          request={null}
          onRendered={onRendered}
          onRenderFailed={onRenderFailed}
        />,
      );
    });
    await act(async () => {
      root.render(
        <>
          <MermaidIframeRuntime
            request={null}
            onRendered={onRendered}
            onRenderFailed={onRenderFailed}
          />
          <MermaidIframeRuntime
            request={null}
            onRendered={onRendered}
            onRenderFailed={onRenderFailed}
          />
        </>,
      );
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(container.querySelectorAll("iframe")).toHaveLength(2);
  });

  it("reports failure instead of rendering when the runtime fetch fails", async () => {
    const fetchMock = vi.fn(async () => ({ ok: false, status: 500, text: async () => "" }));
    vi.stubGlobal("fetch", fetchMock);
    const onRendered = vi.fn();
    const onRenderFailed = vi.fn();

    await act(async () => {
      root.render(
        <MermaidIframeRuntime
          request={FAILED_REQUEST}
          onRendered={onRendered}
          onRenderFailed={onRenderFailed}
        />,
      );
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(container.querySelector("iframe")).toBeNull();
    expect(onRenderFailed).toHaveBeenCalledWith(1);
  });
});
