import { describe, expect, it } from "vitest";
import { formatFileSize } from "./format-file-size";

describe("formatFileSize", () => {
  it("labels binary units and rolls over at the displayed 1024.0 boundary", () => {
    expect(formatFileSize(0)).toBe("0 B");
    expect(formatFileSize(1023)).toBe("1023 B");
    expect(formatFileSize(1024)).toBe("1.0 KiB");
    expect(formatFileSize(1536)).toBe("1.5 KiB");
    expect(formatFileSize(1048576)).toBe("1.0 MiB");
    expect(formatFileSize(1073741824)).toBe("1.0 GiB");
    // One byte under 1 MiB rounds to 1024.0 KiB at one decimal; show the next unit instead.
    expect(formatFileSize(1048575)).toBe("1.0 MiB");
  });

  it("treats non-finite and negative sizes as missing", () => {
    expect(formatFileSize(Number.NaN)).toBe("—");
    expect(formatFileSize(Number.POSITIVE_INFINITY)).toBe("—");
    expect(formatFileSize(-1)).toBe("—");
  });
});
