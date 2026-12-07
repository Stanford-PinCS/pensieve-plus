"use strict";
const fs = require("fs");
const path = require("path");

/**
 * LLM-backed code review call. Works with any provider that speaks the
 * OpenAI-style chat-completions API (set LLM_ENDPOINT / LLM_MODEL / LLM_API_KEY).
 * What the model actually looks for lives in
 * data/reviewInstructions.txt, not here — that file is meant to be edited freely
 * by whoever runs this (it's read fresh on every call, no restart needed). This
 * module only owns the scaffolding: injecting the code sample and enforcing the
 * output shape the rest of the app depends on.
 *
 * Requires:
 *   - Node 18+ (global fetch available)
 *   - process.env.LLM_API_KEY
 *
 * Optional:
 *   - process.env.LLM_ENDPOINT (default: OpenAI's chat-completions URL)
 *   - process.env.LLM_MODEL (default: gpt-4o-mini)
 */

const LLM_API_KEY = process.env.LLM_API_KEY || "";
const LLM_ENDPOINT =
  process.env.LLM_ENDPOINT || "https://api.openai.com/v1/chat/completions";
const LLM_MODEL = process.env.LLM_MODEL || "gpt-4o-mini";

const INSTRUCTIONS_FILE = path.join(__dirname, "..", "data", "reviewInstructions.txt");

function loadReviewInstructions() {
  try {
    return fs.readFileSync(INSTRUCTIONS_FILE, "utf8");
  } catch {
    return "";
  }
}

function buildPrompt(codeSample) {
  const instructions = loadReviewInstructions();
  return `
${instructions}

Respond with a single JSON object:
{
  "probability": <float 0-100>,
  "findings": [ { "snippet": "<smallest exact code phrase, ≤ 200 chars>", "reason": "<concise explanation>" } ]
}
If there's nothing to flag: return {}.

### Code:
${codeSample}
`.trim();
}

const jsonSchema = {
  name: "code_review_result",
  strict: true,
  schema: {
    type: "object",
    properties: {
      probability: { type: "number" },
      findings: {
        type: "array",
        items: {
          type: "object",
          properties: {
            snippet: { type: "string" },
            reason: { type: "string" },
          },
          required: ["snippet", "reason"],
          additionalProperties: false,
        },
      },
    },
    required: ["probability", "findings"],
    additionalProperties: false,
  },
};

async function runCodeReview(codeSample) {
  // If not configured, return null so caller can degrade gracefully.
  if (!LLM_API_KEY) return null;

  const payload = {
    model: LLM_MODEL,
    messages: [
      {
        role: "system",
        content:
          "Return ONLY valid JSON that matches the provided schema. No code fences, no commentary.",
      },
      { role: "user", content: buildPrompt(codeSample) },
    ],
    response_format: {
      type: "json_schema",
      json_schema: jsonSchema,
    },
  };

  const resp = await fetch(LLM_ENDPOINT, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${LLM_API_KEY}`,
    },
    body: JSON.stringify(payload),
  });

  if (!resp.ok) {
    const txt = await resp.text().catch(() => "");
    throw new Error(
      `[llmReviewClient] ${resp.status} ${resp.statusText} ${txt}`.trim()
    );
  }

  const data = await resp.json();

  const content = data?.choices?.[0]?.message?.content;
  if (typeof content !== "string" || !content.trim()) {
    return { probability: 0, findings: [] };
  }

  const parsed = JSON.parse(content);

  if (!parsed || typeof parsed !== "object") {
    return { probability: 0, findings: [] };
  }

  if (!("probability" in parsed) || !("findings" in parsed)) {
    return { probability: 0, findings: [] };
  }

  const probability =
    typeof parsed.probability === "number" ? parsed.probability : 0;
  const findings = Array.isArray(parsed.findings) ? parsed.findings : [];

  return { probability, findings };
}

module.exports = { runCodeReview };
