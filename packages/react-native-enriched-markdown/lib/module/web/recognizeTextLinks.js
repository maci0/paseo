"use strict";

/**
 * Web counterpart of the native TextLinkRecognizer: turns regex matches in plain
 * text, and whole inline-code spans, into Link nodes marked `recognizedLink`.
 * Existing links, code blocks, media and math stay opaque.
 */

const OPAQUE = new Set(['Link', 'CodeBlock', 'Image', 'Video', 'LatexMathInline', 'LatexMathDisplay']);
function flagsOf(regex, extra) {
  let flags = extra;
  if (regex.ignoreCase) flags += 'i';
  if (regex.dotAll) flags += 's';
  return flags;
}
const COMPILE_CACHE_MAX = 128;
const compileCache = new Map();
function compile(regex, wholeSpan) {
  if (!regex || regex.source.length === 0) return null;
  const flags = wholeSpan ? flagsOf(regex, '') : flagsOf(regex, 'g');
  const key = `${wholeSpan ? 'w' : 'g'}:${flags}:${regex.source}`;
  let compiled = compileCache.get(key);
  if (compiled === undefined) {
    try {
      compiled = new RegExp(wholeSpan ? `^(?:${regex.source})$` : regex.source, flags);
    } catch {
      compiled = null;
    }
    if (compileCache.size >= COMPILE_CACHE_MAX) compileCache.clear();
    compileCache.set(key, compiled);
  }
  return compiled;
}
function recognizedLink(child, url) {
  return {
    type: 'Link',
    attributes: {
      url,
      recognizedLink: 'true'
    },
    children: [child]
  };
}
function transform(node, textRegex, codeRegex) {
  if (OPAQUE.has(node.type)) return [node];
  if (node.type === 'Code') {
    const content = (node.children ?? []).map(c => c.content ?? '').join('');
    if (content.length > 0 && codeRegex && codeRegex.test(content)) {
      return [recognizedLink(node, content)];
    }
    return [node];
  }
  if (node.type === 'Text') {
    if (!textRegex) return [node];
    const content = node.content ?? '';
    const result = [];
    let offset = 0;
    textRegex.lastIndex = 0;
    for (const match of content.matchAll(textRegex)) {
      const start = match.index ?? 0;
      const matched = match[0];
      if (matched.length === 0) continue;
      if (start > offset) {
        result.push({
          ...node,
          content: content.slice(offset, start)
        });
      }
      result.push(recognizedLink({
        ...node,
        content: matched
      }, matched));
      offset = start + matched.length;
    }
    if (offset === 0) return [node];
    if (offset < content.length) {
      result.push({
        ...node,
        content: content.slice(offset)
      });
    }
    return result;
  }
  if (!node.children || node.children.length === 0) return [node];
  const children = transformChildren(node.children, textRegex, codeRegex);
  return [children === node.children ? node : {
    ...node,
    children
  }];
}

// Returns the same array when no child changed, so untouched subtrees are not copied.
function transformChildren(children, textRegex, codeRegex) {
  let result = null;
  children.forEach((child, index) => {
    const transformed = transform(child, textRegex, codeRegex);
    const unchanged = transformed.length === 1 && transformed[0] === child;
    if (result === null) {
      if (unchanged) return;
      result = children.slice(0, index);
    }
    result.push(...transformed);
  });
  return result ?? children;
}
export function recognizeTextLinks(ast, textLinkRegex, inlineCodeLinkRegex) {
  const textRegex = compile(textLinkRegex, false);
  const codeRegex = compile(inlineCodeLinkRegex, true);
  if (!textRegex && !codeRegex) return ast;
  return transform(ast, textRegex, codeRegex)[0] ?? ast;
}
//# sourceMappingURL=recognizeTextLinks.js.map