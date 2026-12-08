import { StringDecoder } from "node:string_decoder";

/** Splits Git output into fields while retaining only a field that spans chunks. */
export function createGitOutputFields(delimiter: string, readField: (field: string) => void) {
  const decoder = new StringDecoder("utf8");
  let pending = "";

  function readChunk(chunk: string): void {
    const text = pending + chunk;
    let start = 0;
    for (let end = text.indexOf(delimiter); end >= 0; end = text.indexOf(delimiter, start)) {
      readField(text.slice(start, end));
      start = end + delimiter.length;
    }
    pending = text.slice(start);
  }

  return {
    write(chunk: Buffer) {
      readChunk(decoder.write(chunk));
    },
    finish(buffered = "") {
      readChunk(decoder.end() + buffered);
      if (pending) readField(pending);
      pending = "";
    },
  };
}
