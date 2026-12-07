import type { CappedAssistantMessage } from "./assistant-message-render-limit.shared";
export {
  getUtf8ByteLength,
  type CappedAssistantMessage,
} from "./assistant-message-render-limit.shared";

const graphemeSegmenter =
  typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;

export const ASSISTANT_MESSAGE_RENDER_CHARACTER_LIMIT = 32_000;

export function capAssistantMessageForRender(message: string): CappedAssistantMessage {
  if (message.length <= ASSISTANT_MESSAGE_RENDER_CHARACTER_LIMIT) {
    return { text: message, capped: false };
  }

  let end = ASSISTANT_MESSAGE_RENDER_CHARACTER_LIMIT;
  // Two ASCII code units always sit on a grapheme boundary, except CR x LF,
  // which is one cluster. Every other pair falls through to the segmenter.
  const beforeLimit = message.charCodeAt(end - 1);
  const atLimit = message.charCodeAt(end);
  const splitsCluster =
    beforeLimit >= 0x80 || atLimit >= 0x80 || (beforeLimit === 0x0d && atLimit === 0x0a);
  if (graphemeSegmenter && splitsCluster) {
    end = graphemeSegmenter.segment(message).containing(end)!.index;
  } else if (graphemeSegmenter) {
    // `end` already sits on a boundary; leave it.
  } else {
    const finalCodeUnit = message.charCodeAt(end - 1);
    if (finalCodeUnit >= 0xd800 && finalCodeUnit <= 0xdbff) {
      end -= 1;
    }
  }

  return { text: message.slice(0, end), capped: true };
}
