"use strict";

// commitSummaries.cjs
// Persists AI-generated commit summaries to a JSON file.
// Structure: { [student]: { [assignment]: { [sha]: summaryString } } }
//
// All writes go through a serial queue to avoid concurrent write conflicts.

const fs = require("fs");
const path = require("path");

const SUMMARIES_FILE = path.join(__dirname, "..", "data", "commitSummaries.json");

// In-memory set of shas currently being generated — prevents double-queuing
const pendingShas = new Set();

// ---------- Read / Write ----------

async function readSummariesFile() {
  try {
    const raw = await fs.promises.readFile(SUMMARIES_FILE, "utf8");
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

async function writeSummariesFile(data) {
  await fs.promises.writeFile(SUMMARIES_FILE, JSON.stringify(data, null, 2));
}

// ---------- Write queue ----------

let writeQueue = Promise.resolve();

function safeWriteSummaries(updateFn) {
  writeQueue = writeQueue.then(async () => {
    try {
      const current = await readSummariesFile();
      const updated = updateFn(current);
      await writeSummariesFile(updated);
    } catch (e) {
      console.error("[commitSummaries] write error:", e?.message || e);
    }
  });
  return writeQueue;
}

// ---------- Public API ----------

// Save a summary for a specific student/assignment/sha
async function setSummary(student, assignment, sha, summary) {
  pendingShas.delete(`${student}:${assignment}:${sha}`);
  return safeWriteSummaries((current) => {
    if (!current[student]) current[student] = {};
    if (!current[student][assignment]) current[student][assignment] = {};
    current[student][assignment][sha] = summary;
    return current;
  });
}

// Get all summaries for a student/assignment
async function getSummaries(student, assignment) {
  const data = await readSummariesFile();
  return data[student]?.[assignment] || {};
}

// Check if a sha already has a summary or is pending
async function hasSummary(student, assignment, sha) {
  const key = `${student}:${assignment}:${sha}`;
  if (pendingShas.has(key)) return true;
  const data = await readSummariesFile();
  const val = data[student]?.[assignment]?.[sha];
  // treat missing or empty string as not having a summary
  return typeof val === "string" && val.length > 0;
}

// Mark a sha as pending (being generated)
function markPending(student, assignment, sha) {
  pendingShas.add(`${student}:${assignment}:${sha}`);
}

// Clear pending marker without saving (e.g. on error)
function clearPending(student, assignment, sha) {
  pendingShas.delete(`${student}:${assignment}:${sha}`);
}

module.exports = { setSummary, getSummaries, hasSummary, markPending, clearPending };
