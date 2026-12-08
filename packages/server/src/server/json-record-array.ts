type ArrayState = "start" | "first" | "value" | "separator" | "end";

function nextArrayState(state: ArrayState, char: string): ArrayState {
  if (state === "start" && char === "[") return "first";
  if ((state === "first" || state === "separator") && char === "]") return "end";
  if (state === "separator" && char === ",") return "value";
  throw new SyntaxError("Invalid JSON record array");
}

/** Reads an array of JSON objects while holding only the current record and stream chunk. */
export async function readJsonRecordArray(
  chunks: AsyncIterable<string>,
  readRecord: (record: unknown) => void,
): Promise<void> {
  let state: ArrayState = "start";
  let depth = 0;
  let quoted = false;
  let escaped = false;
  let pending = "";

  function scanRecordChar(char: string): void {
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') quoted = false;
    } else if (char === '"') {
      quoted = true;
    } else if (char === "{" || char === "[") {
      depth++;
    } else if (char === "}" || char === "]") {
      depth--;
    }
  }

  for await (const chunk of chunks) {
    let recordStart = depth > 0 ? 0 : -1;
    for (let index = 0; index < chunk.length; index++) {
      const char = chunk[index]!;
      if (depth > 0) {
        scanRecordChar(char);
        if (depth > 0) continue;
        readRecord(JSON.parse(pending + chunk.slice(recordStart, index + 1)));
        pending = "";
        recordStart = -1;
        state = "separator";
      } else if ((state === "first" || state === "value") && char === "{") {
        depth = 1;
        recordStart = index;
      } else if (char !== " " && char !== "\t" && char !== "\r" && char !== "\n") {
        state = nextArrayState(state, char);
      }
    }
    if (recordStart >= 0) pending += chunk.slice(recordStart);
  }
  if (state !== "end") throw new SyntaxError("Incomplete JSON record array");
}
