// snippetRanges.cjs
"use strict";

function buildLineStarts(code) {
  const starts = [0];
  for (let i = 0; i < code.length; i++) {
    if (code[i] === "\n") starts.push(i + 1);
  }
  return starts;
}

function lineOfPos(lineStarts, pos) {
  let lo = 0;
  let hi = lineStarts.length - 1;

  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid] <= pos) lo = mid + 1;
    else hi = mid - 1;
  }

  // hi is last valid <= pos
  return Math.max(1, hi + 1); // 1-indexed line number
}

/**
 * @param {string} code
 * @param {{snippet:string, reason:string}[]} violations
 * @returns {{startLine:number, endLine:number, reason:string, snippet:string}[]}
 */
function mapSnippetsToLineRanges(code, violations) {
  const lineStarts = buildLineStarts(code);
  const out = [];

  for (const v of violations || []) {
    const needle = v?.snippet || "";
    if (!needle) continue;

    let from = 0;
    while (true) {
      const start = code.indexOf(needle, from);
      if (start < 0) break;

      const end = start + needle.length;
      const startLine = lineOfPos(lineStarts, start);
      const endLine = lineOfPos(lineStarts, Math.max(start, end - 1));

      out.push({
        startLine,
        endLine,
        reason: v?.reason || "",
        snippet: needle,
      });

      from = start + 1;
    }
  }

  return out;
}

module.exports = { mapSnippetsToLineRanges };
