import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mermaidRuntimeFileName, mermaidRuntimeHtml } from "./html.gen";

describe("Mermaid runtime document", () => {
  it("ships a closed network policy", () => {
    expect(mermaidRuntimeHtml).toContain("default-src 'none'");
    expect(mermaidRuntimeHtml).toContain("connect-src 'none'");
    expect(mermaidRuntimeHtml).toContain("img-src data: blob:");
    expect(mermaidRuntimeHtml).toContain("font-src 'none'");
    expect(mermaidRuntimeHtml).toContain("frame-src 'none'");
  });

  it("names the web copy by content hash so it can be served immutable", () => {
    const hash = createHash("sha256").update(mermaidRuntimeHtml).digest("hex").slice(0, 16);
    expect(mermaidRuntimeFileName).toBe(`mermaid-runtime-${hash}.html`);
    // web-ui.ts isHashedAsset requires 12+ hex between separators.
    expect(mermaidRuntimeFileName).toMatch(/^mermaid-runtime-[0-9a-f]{16}\.html$/);
  });
});
