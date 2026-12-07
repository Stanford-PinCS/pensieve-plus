"use strict";

const fs = require("fs");
const path = require("path");

const HISTORY_FILE = path.join(__dirname, "..", "data", "studentHistory.json");


async function readHistoryFile() {
  try {
    const raw = await fs.promises.readFile(HISTORY_FILE, "utf8");
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

async function writeHistoryFile(data) {
  await fs.promises.writeFile(HISTORY_FILE, JSON.stringify(data, null, 2));
}

let writeQueue = Promise.resolve();

function safeWriteHistory(updateFn) {
  writeQueue = writeQueue.then(async () => {
    try {
      const current = await readHistoryFile();
      const updated = updateFn(current);
      await writeHistoryFile(updated);
    } catch (e) {
      console.error("[studentHistory] write error:", e?.message || e);
    }
  });
  return writeQueue;
}

async function setStudentHistory(student, assignment, entry) {
  return safeWriteHistory((current) => {
    if (!current[student]) current[student] = {};
    current[student][assignment] = {
      label: entry.label || "on_track",
      flagged: Boolean(entry.flagged),
      flagReason: entry.flagReason || null,
      wasNeedsHelp: Boolean(entry.wasNeedsHelp),
      everFlagged: Boolean(entry.everFlagged),
    };
    return current;
  });
}

async function getStudentHistory(student) {
  const data = await readHistoryFile();
  return data[student] || {};
}

async function getStudentAssignmentHistory(student, assignment) {
  const history = await getStudentHistory(student);
  return history[assignment] || null;
}

module.exports = {
  setStudentHistory,
  getStudentHistory,
  getStudentAssignmentHistory,
};
