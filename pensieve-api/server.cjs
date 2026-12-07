
"use strict";
const express = require("express");
const cors = require("cors");
const morgan = require("morgan");
const fs = require("fs");
const path = require("path");
const AdmZip = require("adm-zip");
const crypto = require("crypto");
const { execFile, spawn } = require("child_process");

const { runCodeReview } = require("./lib/llmReviewClient.cjs");
const { mapSnippetsToLineRanges } = require("./lib/snippetRanges.cjs");
const { setStudentHistory, getStudentHistory, getStudentAssignmentHistory } = require("./lib/studentHistory.cjs");
const { classifyStatus } = require("./lib/classifyStatus.cjs");
const { DUE_DATES } = require("./lib/dueDates.js");
const { setSummary, getSummaries, hasSummary, markPending, clearPending } = require("./lib/commitSummaries.cjs");

const PORT = Number(process.env.PORT || 8080);
const API_TOKEN = (process.env.API_TOKEN || "").trim();


// Optional second gate on top of the bearer token: when enabled, requires an
// identity header (forwarded by a reverse proxy doing SSO) that's present in
// SSO_ALLOWLIST. See extractIdentity() below for the header names checked.
const REQUIRE_SSO = String(process.env.REQUIRE_SSO || "false").toLowerCase() === "true";

const SSO_ALLOWLIST = (process.env.SSO_ALLOWLIST || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const SSO_HEADER_CANDIDATES = (
  process.env.SSO_HEADERS ||
  "remote_user,x-remote-user,x-webauth-user,x-cosign-user,remote-user"
)
  .split(",")
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);

function extractIdentity(req) {
  for (const h of SSO_HEADER_CANDIDATES) {
    const v = req.get(h);
    if (v && typeof v === "string" && v.trim()) return v.trim();
  }
  return null;
}

const ROOT_DIR =
  process.env.ROOT_DIR || "solutions path";

const UPLOADS_ROOT =
  process.env.UPLOADS_ROOT || "student zip upload path";

const WORK_ROOT =
  process.env.WORK_ROOT || "unzipped student solution path";

const ASSIGNMENTS = (process.env.ASSIGNMENTS || "A1,A2,A3,A4,A5,A6,A7")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const SYNC_INTERVAL_SEC = Number(process.env.SYNC_INTERVAL_SEC || 60);
const SYNC_CONCURRENCY = Number(process.env.SYNC_CONCURRENCY || 4);
const MAX_SIM_CACHE_ENTRIES = Number(process.env.MAX_SIM_CACHE_ENTRIES || 50000);

// background compute
const COMPUTE_CONCURRENCY = Number(process.env.COMPUTE_CONCURRENCY || 3);
const UPDATES_MAX_RETURN = Number(process.env.UPDATES_MAX_RETURN || 500);

// Local Ollama instance used to generate per-commit method-change summaries.
const OLLAMA_BASE = process.env.OLLAMA_BASE || "http://127.0.0.1:11434";
const OLLAMA_MODEL = process.env.OLLAMA_MODEL || "llama3.2:3b";

function cacheSet(map, key, val) {
  map.set(key, val);
  if (map.size > MAX_SIM_CACHE_ENTRIES) {
    const firstKey = map.keys().next().value;
    map.delete(firstKey);
  }
}

function stableHash(str) {
  return crypto.createHash("sha1").update(String(str || ""), "utf8").digest("hex");
}

function methodsFingerprint(methods) {
  const arr = Array.isArray(methods) ? methods : [];
  return stableHash(arr.join("|"));
}

function solutionVariantsFingerprint(variants) {
  if (!Array.isArray(variants) || !variants.length) return "no_solutions";
  const joined = variants
    .map((v) => `${v.name}\n${v.code || ""}`)
    .join("\n---VARIANT---\n");
  return stableHash(joined);
}

function detectSolutionsRoot(rootDir) {
  try {
    const cand = path.join(rootDir, "solutions");
    if (fs.existsSync(cand) && fs.statSync(cand).isDirectory()) return cand;
  } catch {}
  return rootDir;
}

const SOLUTIONS_ROOT =
  process.env.SOLUTIONS_ROOT || detectSolutionsRoot(ROOT_DIR);

console.log("RUNNING FILE:", __filename);
console.log("process.env.PORT raw:", JSON.stringify(process.env.PORT));
console.log("ROOT_DIR:", ROOT_DIR);
console.log("SOLUTIONS_ROOT:", SOLUTIONS_ROOT);
console.log("UPLOADS_ROOT:", UPLOADS_ROOT);
console.log("WORK_ROOT:", WORK_ROOT);
console.log("ASSIGNMENTS:", ASSIGNMENTS.join(","));
console.log("SYNC_INTERVAL_SEC:", SYNC_INTERVAL_SEC);
console.log("SYNC_CONCURRENCY:", SYNC_CONCURRENCY);
console.log("MAX_SIM_CACHE_ENTRIES:", MAX_SIM_CACHE_ENTRIES);
console.log("COMPUTE_CONCURRENCY:", COMPUTE_CONCURRENCY);

function getSolutionBasePath(assignment, filenameBase) {
  return path.join(SOLUTIONS_ROOT, assignment, filenameBase);
}

function looksLikeCodeFile(p) {
  const lower = (p || "").toLowerCase();
  return (
    lower.endsWith(".cpp") ||
    lower.endsWith(".cc") ||
    lower.endsWith(".cxx") ||
    lower.endsWith(".h") ||
    lower.endsWith(".hpp") ||
    lower.endsWith(".hh")
  );
}

function loadSolutionVariantObjects(assignment, filenameBase) {
  const base = getSolutionBasePath(assignment, filenameBase);
  if (!fs.existsSync(base)) return [];

  let st;
  try {
    st = fs.statSync(base);
  } catch {
    return [];
  }

  if (st.isFile()) {
    try {
      return [{ name: path.basename(base), code: fs.readFileSync(base, "utf8") }];
    } catch {
      return [];
    }
  }

  if (!st.isDirectory()) return [];

  const collectFromDir = (dirAbs, prefix = "") => {
    let ents = [];
    try {
      ents = fs.readdirSync(dirAbs, { withFileTypes: true });
    } catch {
      return [];
    }

    const files = ents
      .filter((e) => e.isFile())
      .map((e) => path.join(dirAbs, e.name))
      .filter(looksLikeCodeFile)
      .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));

    const out = [];
    for (const f of files) {
      try {
        out.push({
          name: prefix + path.basename(f),
          code: fs.readFileSync(f, "utf8"),
        });
      } catch {}
    }
    return out;
  };

  let variants = collectFromDir(base, "");

  if (!variants.length) {
    const wrapped = path.join(base, filenameBase);
    if (fs.existsSync(wrapped)) {
      try {
        const st2 = fs.statSync(wrapped);

        if (st2.isDirectory()) {
          variants = collectFromDir(wrapped, `${filenameBase}/`);
        }

        if (!variants.length && st2.isFile() && looksLikeCodeFile(wrapped)) {
          variants = [
            {
              name: `${filenameBase}/${path.basename(wrapped)}`,
              code: fs.readFileSync(wrapped, "utf8"),
            },
          ];
        }
      } catch {}
    }
  }

  return variants;
}
// fill in with the desired files and methods
const METHODS_BY_ASSIGNMENT_AND_FILE = {
  A1Example: {
    "file1.cpp": [
      "method1",
      "method2",
    ],
    "file2.cpp": ["method1", "method2"],
  },
};

function getConfiguredFiles(assignment) {
  const entry = METHODS_BY_ASSIGNMENT_AND_FILE[assignment] || {};
  return Object.entries(entry).map(([file, methods]) => ({ file, methods }));
}

const ALLOWED_ORIGINS = [
  "http://localhost:5173",
  "http://127.0.0.1:5173",
  ...(process.env.CORS_ORIGINS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
];

const app = express();
app.disable("x-powered-by");
app.use(morgan("tiny"));
app.use(express.json());

const corsOptions = {
  origin(origin, cb) {
    if (!origin || ALLOWED_ORIGINS.includes(origin)) return cb(null, true);
    return cb(new Error(`CORS blocked: ${origin}`));
  },
  methods: ["GET", "POST", "OPTIONS"],
  allowedHeaders: [
    "Authorization",
    "Content-Type",
    "X-Remote-User",
    "X-WebAuth-User",
    "X-Cosign-User",
    "Remote-User",
  ],
  maxAge: 86400,
};
app.use(cors(corsOptions));
app.options(/.*/, cors(corsOptions));

app.use((req, res, next) => {
  if (req.method === "OPTIONS") return next();

  const auth = req.get("authorization") || req.get("Authorization") || "";
  const m = auth.match(/^Bearer\s+(.+)$/i);
  if (!m || m[1] !== API_TOKEN) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  if (!REQUIRE_SSO) return next();

  const identity = extractIdentity(req);
  if (!identity) {
    return res.status(401).json({
      error: "SSO required",
      detail:
        "No SSO identity header found. Ensure your reverse proxy's SSO/WebAuth layer is in front and forwards the authenticated user (or configure SSO_HEADERS to match your proxy).",
    });
  }

  req.identity = identity;

  if (SSO_ALLOWLIST.length > 0 && !SSO_ALLOWLIST.includes(identity)) {
    return res.status(403).json({ error: "Forbidden", identity });
  }

  next();
});

app.get("/api/whoami", (req, res) => {
  res.json({
    requireSSO: REQUIRE_SSO,
    identity: req.identity || extractIdentity(req) || null,
    allowlistEnabled: SSO_ALLOWLIST.length > 0,
  });
});

function safeJoin(base, ...parts) {
  const joined = path.join(base, ...parts);
  const rel = path.relative(base, joined);
  if (rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return joined;
}

async function listDirs(p) {
  try {
    const ents = await fs.promises.readdir(p, { withFileTypes: true });
    return ents.filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
}

async function listStudentsForAssignment(assignment) {
  const allStudents = await listDirs(UPLOADS_ROOT);

  const students = [];
  for (const s of allStudents) {
    const udir = uploadsDirFor(assignment, s);
    if (udir && fs.existsSync(udir) && fs.statSync(udir).isDirectory()) {
      students.push(s);
    }
  }
  students.sort((x, y) => x.localeCompare(y, undefined, { sensitivity: "base" }));
  return students;
}

async function listFilesRecursive(root) {
  const out = [];
  async function walk(dir, relFromRoot) {
    const ents = await fs.promises.readdir(dir, { withFileTypes: true });
    for (const e of ents) {
      const abs = path.join(dir, e.name);
      const rel = path.join(relFromRoot, e.name);
      if (e.isDirectory()) await walk(abs, rel);
      else if (e.isFile()) out.push(rel);
    }
  }
  await walk(root, "");
  return out;
}

async function listFilesRecursiveWithZips(root) {
  const files = await listFilesRecursive(root);
  const expanded = [];

  for (const rel of files) {
    const abs = path.join(root, rel);
    if (rel.toLowerCase().endsWith(".zip")) {
      try {
        const zip = new AdmZip(abs);
        for (const entry of zip.getEntries()) {
          expanded.push(`ZIP:${rel}/${entry.entryName}`);
        }
      } catch {
        expanded.push(rel);
      }
    } else {
      expanded.push(rel);
    }
  }

  return expanded.sort((a, b) =>
    a.localeCompare(b, undefined, { sensitivity: "base" })
  );
}

function uploadsDirFor(assignment, student) {
  return safeJoin(UPLOADS_ROOT, student, assignment);
}

function workDirFor(assignment, student) {
  return safeJoin(WORK_ROOT, assignment, student);
}

function stateFileFor(assignment, student) {
  return safeJoin(WORK_ROOT, ".state", assignment, `${student}.json`);
}

async function ensureDir(p) {
  await fs.promises.mkdir(p, { recursive: true });
}

async function rmrf(p) {
  await fs.promises.rm(p, { recursive: true, force: true });
}

async function readJson(p) {
  try {
    return JSON.parse(await fs.promises.readFile(p, "utf8"));
  } catch {
    return null;
  }
}

async function writeJson(p, obj) {
  await ensureDir(path.dirname(p));
  await fs.promises.writeFile(p, JSON.stringify(obj, null, 2));
}

async function listZipAbsPaths(dirAbs) {
  try {
    const ents = await fs.promises.readdir(dirAbs, { withFileTypes: true });
    return ents
      .filter((e) => e.isFile() && e.name.toLowerCase().endsWith(".zip"))
      .map((e) => path.join(dirAbs, e.name))
      .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
  } catch {
    return [];
  }
}

async function fingerprintZips(zipAbsPaths) {
  const items = [];
  for (const z of zipAbsPaths) {
    try {
      const st = await fs.promises.stat(z);
      items.push({ path: z, size: st.size, mtimeMs: st.mtimeMs });
    } catch {}
  }
  items.sort((a, b) => a.path.localeCompare(b.path));
  return items;
}

function sameFingerprint(a, b) {
  try {
    return JSON.stringify(a || null) === JSON.stringify(b || null);
  } catch {
    return false;
  }
}

async function syncOneStudentAssignment({ assignment, student }) {
  const udir = uploadsDirFor(assignment, student);
  const wdir = workDirFor(assignment, student);
  const sfile = stateFileFor(assignment, student);

  if (!udir || !wdir || !sfile) return { changed: false, reason: "bad_path" };
  if (!fs.existsSync(udir) || !fs.statSync(udir).isDirectory()) {
    return { changed: false, reason: "no_upload_dir" };
  }

  const zips = await listZipAbsPaths(udir);
  if (!zips.length) return { changed: false, reason: "no_zips" };

  const fp = await fingerprintZips(zips);
  const prev = await readJson(sfile);
  if (prev && sameFingerprint(prev.fingerprint, fp)) {
    return { changed: false, reason: "unchanged" };
  }

  await rmrf(wdir);
  await ensureDir(wdir);

  for (const z of zips) {
    const zip = new AdmZip(z);
    zip.extractAllTo(wdir, true);
  }

  await writeJson(sfile, {
    fingerprint: fp,
    updatedAt: new Date().toISOString(),
    zipCount: zips.length,
  });

  return { changed: true, reason: "updated", zipCount: zips.length };
}

function findGitRepoDirUnder(studentWorkRoot) {
  try {
    if (!studentWorkRoot) return null;
    if (
      !fs.existsSync(studentWorkRoot) ||
      !fs.statSync(studentWorkRoot).isDirectory()
    ) {
      return null;
    }

    if (fs.existsSync(path.join(studentWorkRoot, ".git"))) return studentWorkRoot;

    const ents = fs.readdirSync(studentWorkRoot, { withFileTypes: true });
    for (const e of ents) {
      if (!e.isDirectory()) continue;
      const cand = path.join(studentWorkRoot, e.name);
      if (fs.existsSync(path.join(cand, ".git"))) return cand;
    }

    const maxDepth = 3;
    const stack = [{ dir: studentWorkRoot, depth: 0 }];

    while (stack.length) {
      const { dir, depth } = stack.pop();
      if (depth > maxDepth) continue;

      let subents = [];
      try {
        subents = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const e of subents) {
        if (!e.isDirectory()) continue;
        const cand = path.join(dir, e.name);
        if (fs.existsSync(path.join(cand, ".git"))) return cand;
        stack.push({ dir: cand, depth: depth + 1 });
      }
    }
  } catch (err) {
    console.error("findGitRepoDirUnder error:", err);
  }
  return null;
}

function resolveRepoDir(assignment, student) {
  if (!assignment || !student) return null;
  const root = workDirFor(assignment, student);
  if (!root) return null;
  return findGitRepoDirUnder(root);
}

function shouldExclude(relPath, excludeList) {
  const p = relPath.replace(/\\/g, "/");
  for (const ex of excludeList) {
    if (!ex) continue;
    const norm = ex.replace(/\\/g, "/");
    if (norm.endsWith("/")) {
      if (p.startsWith(norm)) return true;
    } else {
      if (p.includes(norm)) return true;
    }
  }
  return false;
}

function runGit(cwd, args) {
  return new Promise((resolve, reject) => {
    execFile("git", args, { cwd }, (err, stdout, stderr) => {
      if (err) return reject(new Error(stderr || err.message));
      resolve(stdout);
    });
  });
}

async function getHeadSha(repoDir) {
  try {
    return (await runGit(repoDir, ["rev-parse", "HEAD"])).trim();
  } catch {
    return null;
  }
}

function runPythonSimilarity(codeA, codeB, methods) {
  return new Promise((resolve, reject) => {
    const args = [
      path.join(__dirname, "python", "CodeSimilarity.py"),
      "--code-a",
      codeA,
      "--code-b",
      codeB,
      "--methods",
      ...methods,
      "--json",
    ];

    const py = spawn("python3", args, { stdio: ["ignore", "pipe", "pipe"] });

    let out = "";
    let err = "";

    py.stdout.on("data", (d) => (out += d.toString()));
    py.stderr.on("data", (d) => (err += d.toString()));

    py.on("close", (code) => {
      if (code !== 0) {
        return reject(
          new Error(`CodeSimilarity.py exited with ${code}. stderr:\n${err}`)
        );
      }
      try {
        resolve(JSON.parse(out));
      } catch (e) {
        reject(
          new Error(`Failed to parse JSON from CodeSimilarity.py: ${e.message}`)
        );
      }
    });
  });
}

async function runPythonSimilarityBestOf(studentCode, solutionVariantObjs, methods) {
  const vars = Array.isArray(solutionVariantObjs) ? solutionVariantObjs : [];
  if (!vars.length) return null;

  let best = null;

  for (const v of vars) {
    try {
      const r = await runPythonSimilarity(studentCode, v.code, methods);
      const p =
        typeof r?.probability_of_success === "number"
          ? r.probability_of_success
          : null;
      if (p == null) continue;

      if (!best || p > best.probability_of_success) {
        best = { ...r, _variantName: v.name };
      }
    } catch {}
  }

  return best;
}

async function computeActiveMinutesFromRepo(repoDir) {
  const logOut = await runGit(repoDir, [
    "log",
    "--first-parent",
    "--no-merges",
    "--pretty=format:%ct",
  ]);

  let times = logOut
    .trim()
    .split("\n")
    .map((t) => Number(t))
    .filter((x) => Number.isFinite(x));

  if (times.length < 2) {
    return {
      totalActiveMinutes: 0,
      totalBreakMinutes: 0,
      maxSessionMinutes: 0,
      longSessionCount: 0,
      longSessionPresent: 0,
      lastCommitTimeSec: times.length === 1 ? times[0] : null,
      totalCommitCount: times.length,
    };
  }

  times.sort((a, b) => a - b);

  const BREAK_SEC = 30 * 60;

  let totalActiveSec = 0;
  let totalBreakSec = 0;

  let curSessionSec = 0;
  let maxSessionSec = 0;
  let longSessionCount = 0;

  for (let i = 1; i < times.length; i++) {
    const gap = times[i] - times[i - 1];

    if (gap <= 0) continue;

    if (gap <= BREAK_SEC) {
      totalActiveSec += gap;
      curSessionSec += gap;
    } else {
      totalBreakSec += gap;
      maxSessionSec = Math.max(maxSessionSec, curSessionSec);
      if (curSessionSec >= BREAK_SEC) longSessionCount += 1;
      curSessionSec = 0;
    }
  }

  maxSessionSec = Math.max(maxSessionSec, curSessionSec);
  if (curSessionSec >= BREAK_SEC) longSessionCount += 1;

  return {
    totalActiveMinutes: totalActiveSec / 60,
    totalBreakMinutes: totalBreakSec / 60,
    maxSessionMinutes: maxSessionSec / 60,
    longSessionCount,
    longSessionPresent: longSessionCount > 0 ? 1 : 0,
    lastCommitTimeSec: times[times.length - 1],
    totalCommitCount: times.length,
  };
}

function chooseFilePathForCommit(commit, filenameBase) {
  const changedPaths = Array.isArray(commit?.changedPaths)
    ? commit.changedPaths
    : [];
  const found = changedPaths.find((p) => path.basename(p) === filenameBase);
  return found || filenameBase;
}

function formatDeltaSeconds(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const days = Math.floor(s / 86400);
  const hours = Math.floor((s % 86400) / 3600);
  const mins = Math.floor((s % 3600) / 60);

  if (days > 0) return `${days}d ${hours}h ${mins}m`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

function computeCopyPasteSus(commits) {
  const arr = Array.isArray(commits) ? commits : [];
  if (arr.length < 2) return new Map();

  const linesAddedList = [];
  const timeGapMinutesList = [];
  for (let i = 1; i < arr.length; i++) {
    const cur = arr[i];
    const prev = arr[i - 1];
    const lines = Number(cur?.linesAdded ?? 0);
    const deltaSec = Math.max(
      0,
      Number(cur?.authorTimeSec ?? 0) - Number(prev?.authorTimeSec ?? 0)
    );
    const deltaMin = deltaSec / 60;
    linesAddedList.push(lines);
    timeGapMinutesList.push(deltaMin);
  }

  const meanLines =
    linesAddedList.reduce((s, v) => s + v, 0) / (linesAddedList.length || 1);

  const stdLines = Math.sqrt(
    linesAddedList.reduce((s, v) => s + Math.pow(v - meanLines, 2), 0) /
      (linesAddedList.length || 1)
  );

  const sortedTimes = [...timeGapMinutesList].sort((a, b) => a - b);
  let medianTime = 1;
  if (sortedTimes.length === 0) medianTime = 1;
  else if (sortedTimes.length % 2 === 1)
    medianTime = sortedTimes[Math.floor(sortedTimes.length / 2)];
  else {
    const mid1 = sortedTimes[sortedTimes.length / 2 - 1];
    const mid2 = sortedTimes[sortedTimes.length / 2];
    medianTime = (mid1 + mid2) / 2;
  }

  const out = new Map();
  for (let i = 1; i < arr.length; i++) {
    const cur = arr[i];
    const sha = cur?.sha;
    if (!sha) continue;

    const lines = linesAddedList[i - 1];
    const deltaMin = timeGapMinutesList[i - 1];

    const reasons = [];
    let superHigh = false;

    if (
      stdLines > 0 &&
      lines > meanLines + 2 * stdLines &&
      deltaMin < medianTime / 2
    ) {
      superHigh = true;
      reasons.push(
        `zscore_lines_and_fast: lines=${lines} > mean+2std=${(
          meanLines + 2 * stdLines
        ).toFixed(1)} and dt=${deltaMin.toFixed(2)}m < median/2=${(
          medianTime / 2
        ).toFixed(2)}m`
      );
    }

    const charsPerLineAverage = 50;
    const totalChars = lines * charsPerLineAverage;
    const denomSeconds = Math.max(1, deltaMin * 60);
    const charsPerSecond = totalChars / denomSeconds;

    if (charsPerSecond > 5.0) {
      superHigh = true;
      reasons.push(
        `chars_per_second: cps=${charsPerSecond.toFixed(
          2
        )} > 5.0 (lines=${lines}, dt=${deltaMin.toFixed(2)}m)`
      );
    }

    out.set(
      sha,
      superHigh
        ? { codeSusIndex: "Super High", reasons }
        : { codeSusIndex: "", reasons: [] }
    );
  }

  const firstSha = arr[0]?.sha;
  if (firstSha && !out.has(firstSha))
    out.set(firstSha, { codeSusIndex: "", reasons: [] });

  return out;
}

function computeAddedLineIndices(oldText, newText) {
  const oldLines = (oldText || "").split("\n");
  const newLines = (newText || "").split("\n");
  const oldBuckets = new Map();
  oldLines.forEach((line, idx) => {
    if (!oldBuckets.has(line)) oldBuckets.set(line, []);
    oldBuckets.get(line).push(idx);
  });

  const usedOld = new Set();
  const added = [];
  newLines.forEach((line, idx) => {
    const bucket = oldBuckets.get(line);
    if (!bucket || bucket.length === 0) {
      added.push(idx);
      return;
    }
    let found = false;
    for (const oldIdx of bucket) {
      if (!usedOld.has(oldIdx)) {
        usedOld.add(oldIdx);
        found = true;
        break;
      }
    }
    if (!found) added.push(idx);
  });
  return added;
}

function indicesToRanges(indices0Based) {
  const sorted = [...(indices0Based || [])]
    .filter(Number.isFinite)
    .sort((a, b) => a - b);

  const ranges = [];
  let start = null;
  let prev = null;

  for (const idx of sorted) {
    if (start == null) {
      start = idx;
      prev = idx;
      continue;
    }
    if (idx === prev + 1) {
      prev = idx;
      continue;
    }
    ranges.push({ startLine: start + 1, endLine: prev + 1 });
    start = idx;
    prev = idx;
  }
  if (start != null) ranges.push({ startLine: start + 1, endLine: prev + 1 });
  return ranges;
}

const similarityPerCommitCache = new Map();
const similarityPerFileCache = new Map();
const gitCommitsCache = new Map();

const summaryCache = {
  similarity: new Map(),
  review: new Map(),
};

const progressByAssignment = new Map(); // assignment -> { total, done, phase, startedAtIso, lastUpdateIso }
const updateLog = []; // { tsIso, assignment, student, kind }

function pushUpdate(assignment, student, kind) {
  const tsIso = new Date().toISOString();
  updateLog.push({ tsIso, assignment, student, kind });
  if (updateLog.length > 100000) updateLog.splice(0, updateLog.length - 50000);
  const prog = progressByAssignment.get(assignment);
  if (prog) prog.lastUpdateIso = tsIso;
}

function setProgress(assignment, patch) {
  const cur =
    progressByAssignment.get(assignment) || {
      total: 0,
      done: 0,
      phase: "idle",
      startedAtIso: null,
      lastUpdateIso: null,
    };
  const next = { ...cur, ...patch };
  progressByAssignment.set(assignment, next);
}

// LLM-based per-commit method-change summaries (via local Ollama), can be updated to any API call

function extractMethodBody(source, method) {
  if (!source) return null;
  const escaped = method.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const sigRegex = new RegExp(`(?:^|[^\\w:~])${escaped}\\s*\\(`);
  const lines = source.split("\n");
  for (let startLine = 0; startLine < lines.length; startLine++) {
    if (!sigRegex.test(lines[startLine])) continue;
    let openLine = -1;
    for (let i = startLine; i < Math.min(startLine + 6, lines.length); i++) {
      const line = lines[i];
      const semiIdx = line.indexOf(";");
      const braceIdx = line.indexOf("{");
      if (braceIdx >= 0 && (semiIdx < 0 || braceIdx < semiIdx)) { openLine = i; break; }
      if (semiIdx >= 0) break;
    }
    if (openLine < 0) continue;
    let depth = 0, started = false, endLine = -1;
    for (let i = openLine; i < lines.length; i++) {
      for (const ch of lines[i]) {
        if (ch === "{") { depth++; started = true; }
        else if (ch === "}") { depth--; if (started && depth === 0) { endLine = i; break; } }
      }
      if (endLine >= 0) break;
    }
    if (endLine < 0) continue;
    return lines.slice(startLine, endLine + 1).join("\n");
  }
  return null;
}

function normalizeBodyStr(body) {
  if (!body) return "";
  return body.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "").replace(/\s+/g, "").trim();
}

function isStubBodyStr(body) {
  if (!body) return true;
  const open = body.indexOf("{");
  const close = body.lastIndexOf("}");
  if (open < 0 || close < 0 || close <= open) return false;
  const inner = body.slice(open + 1, close);
  const stripped = inner.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "").replace(/\s+/g, "");
  if (stripped === "") return true;
  if (/\b(if|else|for|while|switch|do|case)\b/.test(inner)) return false;
  if (/\bTODO\b/i.test(inner)) return true;
  const withoutReturn = inner.replace(/\breturn\b/g, "");
  const hasCall = /\b[a-zA-Z_][\w:]*\s*\(/.test(withoutReturn);
  if (!hasCall && stripped.length < 80) return true;
  return false;
}

async function ollamaChat(prompt, maxTokens = 300) {
  try {
    const res = await fetch(`${OLLAMA_BASE}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: OLLAMA_MODEL,
        messages: [{ role: "user", content: prompt }],
        think: false,
        stream: false,
        options: { temperature: 0.1, num_predict: maxTokens },
      }),
      signal: AbortSignal.timeout(60000),
    });
    if (!res.ok) return "";
    const data = await res.json();
    return (data.message?.content || "").trim();
  } catch {
    return "";
  }
}

async function describeMethodLogicBackend(body) {
  return ollamaChat(
    `In ONE terse sentence (no preamble, no quotes, no explanation), describe what this C++ method does:\n\n\`\`\`cpp\n${body}\n\`\`\``,
    120
  );
}

function buildScrapBlockBackend(file, method, description) {
  return `### ${file}: ${method}
- **Approach removed:** ${description || "Prior implementation"}
- **Replaced with:** None
- **Logic changes:** None
- **Minor changes:** None`;
}

async function summarizeMethodChangeBackend(file, method, oldBody, newBody) {
  const prompt = `Analyze a change to ONE method in a course assignment file.

File: ${file}
Method: ${method}

BEFORE:
\`\`\`cpp
${oldBody || "(method did not exist)"}
\`\`\`

AFTER:
\`\`\`cpp
${newBody || "(method removed)"}
\`\`\`

If the logic is unchanged (only comments, whitespace, or renames), output NOTHING.
Otherwise, emit EXACTLY this block and nothing else:

### ${file}: ${method}
- **Approach removed:** <what prior approach was deleted, or "None">
- **Replaced with:** <new approach introduced, or "None">
- **Logic changes:** <what the logic now does differently, or "None">
- **Minor changes:** <tiny tweaks like renames/comments, or "None">

Be terse — one sentence per field. No preamble, no explanation.`;
  return ollamaChat(prompt, 300);
}

async function summarizeCommitBackend(assignment, student, sha, prevSha, repoDir, configuredFiles) {
  const perFileBlocks = await Promise.all(
    configuredFiles.map(async ({ file: filenameBase, methods }) => {
      if (!methods.length) return [];
      try {
        const [oldCode, newCode] = await Promise.all([
          prevSha ? runGit(repoDir, ["show", `${prevSha}:${filenameBase}`]).catch(() => "") : Promise.resolve(""),
          runGit(repoDir, ["show", `${sha}:${filenameBase}`]).catch(() => ""),
        ]);
        if (!oldCode && !newCode) return [];
        if (oldCode === newCode) return [];
        if (normalizeBodyStr(oldCode) === normalizeBodyStr(newCode)) return [];

        return await Promise.all(
          methods.map(async (m) => {
            const oldBody = extractMethodBody(oldCode, m) || "";
            const newBody = extractMethodBody(newCode, m) || "";
            if (oldBody === newBody) return "";
            if (normalizeBodyStr(oldBody) === normalizeBodyStr(newBody)) return "";
            if (oldBody && !isStubBodyStr(oldBody) && isStubBodyStr(newBody)) {
              const desc = await describeMethodLogicBackend(oldBody);
              return buildScrapBlockBackend(filenameBase, m, desc);
            }
            return await summarizeMethodChangeBackend(filenameBase, m, oldBody, newBody);
          })
        );
      } catch {
        return [];
      }
    })
  );
  return perFileBlocks.flat().filter(Boolean).join("\n\n");
}

// Queue of summary jobs — processed by a dedicated worker
const summaryQueue = [];
const summaryQueuedKeys = new Set();

function enqueueSummary({ assignment, student, sha, prevSha }) {
  const key = `${assignment}:${student}:${sha}`;
  if (summaryQueuedKeys.has(key)) return;
  summaryQueuedKeys.add(key);
  summaryQueue.push({ assignment, student, sha, prevSha });
}

async function summaryWorkerLoop() {
  console.log("[summary-worker] started");
  while (true) {
    const job = summaryQueue.shift();
    if (!job) { await new Promise((r) => setTimeout(r, 500)); continue; }
    const { assignment, student, sha, prevSha } = job;
    const key = `${assignment}:${student}:${sha}`;
    summaryQueuedKeys.delete(key);

    console.log(`[summary-worker] processing ${student}/${assignment}/${sha.slice(0,7)}`);
    try {
      if (await hasSummary(student, assignment, sha)) {
        console.log(`[summary-worker] skipping ${sha.slice(0,7)} — already cached`);
        continue;
      }
      markPending(student, assignment, sha);

      const repoDir = resolveRepoDir(assignment, student);
      if (!repoDir) {
        console.log(`[summary-worker] no repoDir for ${student}/${assignment}`);
        clearPending(student, assignment, sha);
        continue;
      }

      const configuredFiles = getConfiguredFiles(assignment);
      const summary = await summarizeCommitBackend(assignment, student, sha, prevSha, repoDir, configuredFiles);

      if (summary) {
        await setSummary(student, assignment, sha, summary);
        console.log(`[summary-worker] saved ${student}/${assignment}/${sha.slice(0,7)} length=${summary.length}`);
      } else {
        await setSummary(student, assignment, sha, "");
        console.log(`[summary-worker] empty summary for ${student}/${assignment}/${sha.slice(0,7)}`);
        clearPending(student, assignment, sha);
      }
    } catch (e) {
      clearPending(student, assignment, sha);
      console.error(`[summary-worker] error ${student}/${assignment}/${sha.slice(0,7)}:`, e?.message || e);
    }
  }
}

// Enqueue summaries for all commits of a student/assignment (called after similarity sweep)
async function enqueueSummariesForStudent(assignment, student) {
  const repoDir = resolveRepoDir(assignment, student);
  if (!repoDir) return;
  const configuredFiles = getConfiguredFiles(assignment);
  if (!configuredFiles.length) return;

  let enqueued = 0;
  for (const { file: filenameBase } of configuredFiles) {
    let commits = [];
    try {
      commits = await getCommitsForFile(assignment, student, filenameBase, "build/,output/,.qtc_clangd/,.git/", "cpp");
    } catch (e) {
      console.error(`[summary] getCommitsForFile failed ${student}/${assignment}/${filenameBase}:`, e?.message);
      continue;
    }
    if (!Array.isArray(commits) || commits.length < 2) continue;

    for (let i = 1; i < commits.length; i++) {
      const sha = commits[i].sha;
      const prevSha = commits[i - 1].sha;
      if (await hasSummary(student, assignment, sha)) continue;
      enqueueSummary({ assignment, student, sha, prevSha });
      enqueued++;
    }
  }
  if (enqueued > 0) {
    console.log(`[summary] enqueued ${enqueued} commits for ${student}/${assignment}`);
  }
}

async function enqueueAllSummaries() {
  const allStudents = await listDirs(UPLOADS_ROOT);
  for (const assignment of ASSIGNMENTS) {
    for (const student of allStudents) {
      const udir = uploadsDirFor(assignment, student);
      if (!udir || !fs.existsSync(udir)) continue;
      await enqueueSummariesForStudent(assignment, student);
    }
  }
}

function startSummaryWorker() {
  summaryWorkerLoop().catch((e) => console.error("summary worker died:", e?.message || e));
}

const computeQueue = [];
const computeQueuedKeys = new Set();

function enqueueCompute({ assignment, student, kind, reason }) {
  if (!assignment || !student || !kind) return;
  const key = `${assignment}:${student}:${kind}`;
  if (computeQueuedKeys.has(key)) return;
  computeQueuedKeys.add(key);
  computeQueue.push({ assignment, student, kind, reason: reason || "" });
}

async function computeSimilaritySummaryOne(assignment, student) {
  const configuredFiles = getConfiguredFiles(assignment);
  const repoDir = resolveRepoDir(assignment, student);

  if (!repoDir) {
    return {
      assignment,
      student,
      status: "no_repo",
      averageSimilarity: null,

      totalActiveMinutes: 0,
      maxSessionMinutes: 0,
      longSessionPresent_0_or_1: 0,
      longSessionCount: 0,
      burstMaxDeltaPP: 0,
      copyPasteImproved10pp: 0,
      struggling: 0,
      struggleType: "no_repo",

      fileCount: configuredFiles.length,
      filesWithData: 0,
      errorMessage: "Repo not found (not extracted yet?)",
    };
  }

  const headSha = await getHeadSha(repoDir);

  const cacheKey = `${assignment}:${student}`;
  const cached = summaryCache.similarity.get(cacheKey);
  if (cached && cached.headSha === headSha) return cached.item;

  const exclude = "build/,output/,.qtc_clangd/,.git/";
  const EXT = "cpp";

  const errors = [];
  const fileProbabilities = [];

  for (const { file: filenameBase, methods } of configuredFiles) {
    if (!methods.length) continue;

    const variants = loadSolutionVariantObjects(assignment, filenameBase);
    if (!variants.length) {
      errors.push(
        `No solution variants for ${filenameBase} at ${getSolutionBasePath(
          assignment,
          filenameBase
        )}`
      );
      continue;
    }

    const solFp = solutionVariantsFingerprint(variants);
    const methFp = methodsFingerprint(methods);

    let commits = [];
    try {
      commits = await getCommitsForFile(
        assignment,
        student,
        filenameBase,
        exclude,
        EXT
      );
    } catch (e) {
      errors.push(`git error for ${filenameBase}: ${e.message}`);
      continue;
    }

    if (!Array.isArray(commits) || commits.length === 0) continue;

    const last = commits[commits.length - 1];
    const filePath = chooseFilePathForCommit(last, filenameBase);

    let studentCode = "";
    try {
      studentCode = await runGit(repoDir, ["show", `${last.sha}:${filePath}`]);
    } catch (e) {
      errors.push(`show error for ${filenameBase} at ${last.sha}: ${e.message}`);
      continue;
    }

    try {
      const perFileKey = `${assignment}:${student}:${filenameBase}:${last.sha}:${solFp}:${methFp}`;
      const cachedProb = similarityPerFileCache.get(perFileKey);
      if (typeof cachedProb === "number") {
        fileProbabilities.push(cachedProb);
        continue;
      }

      const simBest = await runPythonSimilarityBestOf(studentCode, variants, methods);
      if (simBest && typeof simBest.probability_of_success === "number") {
        cacheSet(
          similarityPerFileCache,
          perFileKey,
          simBest.probability_of_success
        );
        fileProbabilities.push(simBest.probability_of_success);
      }
    } catch (e) {
      errors.push(`python similarity error for ${filenameBase}: ${e.message}`);
    }
  }

  let activeInfo = {
    totalActiveMinutes: 0,
    maxSessionMinutes: 0,
    longSessionCount: 0,
    longSessionPresent: 0,
  };
  try {
    activeInfo = await computeActiveMinutesFromRepo(repoDir);
  } catch (e) {
    errors.push(`active time error: ${e.message || String(e)}`);
  }

  let burstInfo = {
    burstMaxDeltaPP: 0,
    preBurstSimilarity: null,
    hasCopyPasteBurstJump10pp: 0,
  };
  try {
    burstInfo = await computeBurstMaxDeltaPPForStudent({
      repoDir,
      assignment,
      student,
      configuredFiles,
      exclude,
      ext: EXT,
    });
  } catch (e) {
    errors.push(`burst calc error: ${e.message || String(e)}`);
  }

  const burstMaxDeltaPP = Number(burstInfo.burstMaxDeltaPP || 0);
  const copyPasteImproved10pp = burstInfo.hasCopyPasteBurstJump10pp ? 1 : 0;

  function classifyStrugglingLocal({
    totalActiveMinutes,
    avgSimilarity,
    burstMaxDeltaPP,
    preBurstSimilarity,
    hasCopyPasteBurstJump10pp,
  }) {
    const avg = typeof avgSimilarity === "number" ? avgSimilarity : null;
    const pre =
      typeof preBurstSimilarity === "number" ? preBurstSimilarity : null;

    if (
      totalActiveMinutes >= 120 &&
      avg != null &&
      avg < 50 &&
      !hasCopyPasteBurstJump10pp
    ) {
      return {
        struggling: 1,
        struggleType: "Struggling (>=2h active, avg similarity < 50)",
      };
    }

    const lowAccBeforeCopyPaste = pre != null && pre < 70;

    if (
      lowAccBeforeCopyPaste &&
      totalActiveMinutes >= 60 &&
      hasCopyPasteBurstJump10pp &&
      burstMaxDeltaPP >= 10
    ) {
      return { struggling: 1, struggleType: "Struggling with code burst" };
    }

    if (
      lowAccBeforeCopyPaste &&
      totalActiveMinutes <= 60 &&
      hasCopyPasteBurstJump10pp &&
      burstMaxDeltaPP >= 10
    ) {
      return { struggling: 1, struggleType: "Low effort/big accuracy jumps " };
    }

    return { struggling: 0, struggleType: "Not struggling" };
  }

  let item;
  if (!fileProbabilities.length) {
    const status = errors.length > 0 ? "error" : "no_data";
    item = {
      assignment,
      student,
      status,
      averageSimilarity: null,

      totalActiveMinutes: Number(activeInfo.totalActiveMinutes.toFixed(2)),
      maxSessionMinutes: Number(activeInfo.maxSessionMinutes.toFixed(2)),
      longSessionPresent_0_or_1: activeInfo.longSessionPresent,
      longSessionCount: activeInfo.longSessionCount,
      burstMaxDeltaPP: Number(burstMaxDeltaPP.toFixed(2)),
      copyPasteImproved10pp,
      lastCommitTimeSec: activeInfo.lastCommitTimeSec || null,
      totalCommitCount: activeInfo.totalCommitCount || 0,
      struggling: 0,
      struggleType: "no_data",

      fileCount: configuredFiles.length,
      filesWithData: 0,
      errorMessage: errors.length ? errors.join(" | ") : null,
    };
  } else {
    const avg =
      fileProbabilities.reduce((sum, v) => sum + v, 0) / fileProbabilities.length;

    const struggle = classifyStrugglingLocal({
      totalActiveMinutes: Number(activeInfo.totalActiveMinutes || 0),
      avgSimilarity: avg,
      burstMaxDeltaPP,
      preBurstSimilarity: burstInfo.preBurstSimilarity,
      hasCopyPasteBurstJump10pp: Boolean(burstInfo.hasCopyPasteBurstJump10pp),
    });

    item = {
      assignment,
      student,
      status: "ok",
      averageSimilarity: avg,

      totalActiveMinutes: Number(activeInfo.totalActiveMinutes.toFixed(2)),
      maxSessionMinutes: Number(activeInfo.maxSessionMinutes.toFixed(2)),
      longSessionPresent_0_or_1: activeInfo.longSessionPresent,
      longSessionCount: activeInfo.longSessionCount,
      burstMaxDeltaPP: Number(burstMaxDeltaPP.toFixed(2)),
      copyPasteImproved10pp,
      lastCommitTimeSec: activeInfo.lastCommitTimeSec || null,
      totalCommitCount: activeInfo.totalCommitCount || 0,
      struggling: struggle.struggling,
      struggleType: struggle.struggleType,

      fileCount: configuredFiles.length,
      filesWithData: fileProbabilities.length,
      errorMessage: errors.length ? errors.join(" | ") : null,
    };
  }

  const updatedAtIso = new Date().toISOString();
  summaryCache.similarity.set(cacheKey, { headSha, updatedAtIso, item });
  pushUpdate(assignment, student, "similarity");

  // Write classification result to history if we have real data
  if (item.status === "ok" || item.status === "no_data") {
    try {
      const dueDateRaw = DUE_DATES[assignment] || null;
      const daysUntilDue = dueDateRaw
        ? (Date.parse(dueDateRaw) - Date.now()) / 86400000
        : null;

      // fetch N-1 history for carry-forward
      const assignmentIndex = Object.keys(DUE_DATES).indexOf(assignment);
      const prevAssignment = assignmentIndex > 0
        ? Object.keys(DUE_DATES)[assignmentIndex - 1]
        : null;
      const prevHistory = prevAssignment
        ? await getStudentAssignmentHistory(student, prevAssignment)
        : null;

      const existingEntry = await getStudentAssignmentHistory(student, assignment);

      const result = classifyStatus({
        totalActiveMinutes: item.totalActiveMinutes,
        avgSim: item.averageSimilarity,
        lastCommitTimeSec: item.lastCommitTimeSec,
        totalCommitCount: item.totalCommitCount,
        daysUntilDue,
        struggleType: item.struggleType,
        history: prevHistory,
        currentEntry: existingEntry,
      });

      await setStudentHistory(student, assignment, {
        label: result.label,
        flagged: result.flagged || Boolean(existingEntry?.flagged),
        flagReason: result.flagReason || existingEntry?.flagReason || null,
        wasNeedsHelp: result.label === "needs_help" || Boolean(existingEntry?.wasNeedsHelp),
        everFlagged: result.everFlagged || Boolean(existingEntry?.everFlagged),
      });
    } catch (e) {
      console.error(`[history] write error for ${student}/${assignment}:`, e?.message || e);
    }
  }

  return item;
}

async function computeReviewSummaryOne(assignment, student) {
  const configuredFiles = getConfiguredFiles(assignment);
  const repoDir = resolveRepoDir(assignment, student);

  if (!repoDir) {
    return {
      assignment,
      student,
      status: "no_repo",
      reviewProbability: null,
      reviewFlag: false,
      burstFlag: false,
      findingCount: 0,
      errorMessage: "Repo not found (not extracted yet?)",
    };
  }

  const headSha = await getHeadSha(repoDir);

  const cacheKey = `${assignment}:${student}`;
  const cached = summaryCache.review.get(cacheKey);
  if (cached && cached.headSha === headSha) return cached.item;

  const exclude = "build/,output/,.qtc_clangd/,.git/";
  const EXT = "cpp";

  let worstProb = 0;
  let findingCount = 0;
  let burstFlag = false;
  const errors = [];

  for (const { file: filenameBase } of configuredFiles) {
    let commits = [];
    try {
      commits = await getCommitsForFile(
        assignment,
        student,
        filenameBase,
        exclude,
        EXT
      );
    } catch (e) {
      errors.push(`git error for ${filenameBase}: ${e.message}`);
      continue;
    }

    if (!commits.length) continue;
    if (commits.some((c) => c?.codeSusIndex === "Super High")) burstFlag = true;

    const last = commits[commits.length - 1];
    const filePath = chooseFilePathForCommit(last, filenameBase);

    let code = "";
    try {
      code = await runGit(repoDir, ["show", `${last.sha}:${filePath}`]);
    } catch {
      continue;
    }

    const reviewResult = await runCodeReview(code).catch(() => null);
    if (!reviewResult) continue;

    const findings = Array.isArray(reviewResult.findings) ? reviewResult.findings : [];
    findingCount += findings.length;

    const mapped = mapSnippetsToLineRanges(code, findings);
    const prob = mapped.length ? Number(reviewResult.probability || 0) : 0;
    if (Number.isFinite(prob)) worstProb = Math.max(worstProb, prob);
  }

  const reviewFlag = worstProb >= 50 || burstFlag;

  const item = {
    assignment,
    student,
    status: errors.length ? "error" : "ok",
    reviewProbability: worstProb,
    reviewFlag,
    burstFlag,
    findingCount,
    errorMessage: errors.length ? errors.join(" | ") : null,
  };

  const updatedAtIso = new Date().toISOString();
  summaryCache.review.set(cacheKey, { headSha, updatedAtIso, item });
  pushUpdate(assignment, student, "review");
  return item;
}

async function computeWorkerLoop(workerId) {
  while (true) {
    const job = computeQueue.shift();
    if (!job) {
      await new Promise((r) => setTimeout(r, 100));
      continue;
    }
    const key = `${job.assignment}:${job.student}:${job.kind}`;
    computeQueuedKeys.delete(key);

    try {
      if (job.kind === "similarity") {
        await computeSimilaritySummaryOne(job.assignment, job.student);
        // after similarity is done, queue commit summaries for this student
        enqueueSummariesForStudent(job.assignment, job.student).catch(() => {});
      } else if (job.kind === "review") {
        await computeReviewSummaryOne(job.assignment, job.student);
      }
    } catch (e) {
      console.error(
        `[compute-worker ${workerId}] error kind=${job.kind} assignment=${job.assignment} student=${job.student}:`,
        e?.message || e
      );
      pushUpdate(job.assignment, job.student, job.kind);
    }
  }
}

function startComputeWorkers() {
  for (let i = 0; i < Math.max(1, COMPUTE_CONCURRENCY); i++) {
    computeWorkerLoop(i).catch((e) =>
      console.error("compute worker died:", e?.message || e)
    );
  }
}

async function enqueueInitialSweep() {
  const allStudents = await listDirs(UPLOADS_ROOT);

  for (const assignment of ASSIGNMENTS) {
    const students = [];
    for (const s of allStudents) {
      const udir = uploadsDirFor(assignment, s);
      if (udir && fs.existsSync(udir) && fs.statSync(udir).isDirectory())
        students.push(s);
    }

    setProgress(assignment, {
      total: students.length * 2,
      done: 0,
      phase: "initial_sweep",
      startedAtIso: new Date().toISOString(),
      lastUpdateIso: null,
    });

    for (const s of students) {
      enqueueCompute({ assignment, student: s, kind: "similarity", reason: "initial" });
      enqueueCompute({ assignment, student: s, kind: "review", reason: "initial" });
    }
  }
}

// progress: approximate “done” by cached entries
function recomputeProgressCounters() {
  for (const assignment of ASSIGNMENTS) {
    const prog = progressByAssignment.get(assignment);
    if (!prog) continue;

    let simDone = 0;
    let reviewDone = 0;

    for (const k of summaryCache.similarity.keys()) {
      if (k.startsWith(assignment + ":")) simDone++;
    }
    for (const k of summaryCache.review.keys()) {
      if (k.startsWith(assignment + ":")) reviewDone++;
    }

    const done = simDone + reviewDone;
    setProgress(assignment, { done });
  }
}
setInterval(recomputeProgressCounters, 2000);


async function getCommitsForFile(assignment, student, pathBase, excludeParam, ext) {
  const repoDir = resolveRepoDir(assignment, student);
  if (!repoDir) throw new Error("Repo not found for student/assignment");

  const headSha = await getHeadSha(repoDir);

  const cacheKey = [
    assignment,
    student,
    headSha || "nohead",
    pathBase || "",
    excludeParam || "",
    ext || "",
  ].join("|");

  const cached = gitCommitsCache.get(cacheKey);
  if (cached && cached.headSha === headSha) {
    return cached.commits;
  }

  const excludeList = excludeParam
    ? excludeParam.split(",").map((s) => s.trim()).filter(Boolean)
    : [];

  const logOut = await runGit(repoDir, ["log", "--reverse", "--pretty=format:%H %at"]);

  const rows = logOut
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [sha, ts] = line.split(" ");
      return { sha, authorTimeSec: Number(ts) };
    });

  if (!rows.length) return [];

  const firstTs = rows[0].authorTimeSec;
  const result = [];

  const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
  let lastIncludedAuthorSec = null;

  for (let i = 0; i < rows.length; i++) {
    const { sha, authorTimeSec } = rows[i];
    const parentSha = i === 0 ? EMPTY_TREE : rows[i - 1].sha;

    const diffOut = await runGit(repoDir, ["diff", "--numstat", parentSha, sha]);

    let added = 0;
    let deleted = 0;
    const changedPaths = [];

    diffOut
      .split("\n")
      .filter((line) => line.trim())
      .forEach((line) => {
        const parts = line.split("\t");
        if (parts.length < 3) return;

        const addStr = parts[0];
        const delStr = parts[1];
        const filePath = parts[2];

        if (shouldExclude(filePath, excludeList)) return;

        if (pathBase) {
          const base = path.basename(filePath);
          if (base !== pathBase) return;
        }

        if (ext) {
          const want = `.${ext.replace(/^\./, "")}`.toLowerCase();
          if (!filePath.toLowerCase().endsWith(want)) return;
        }

        const aNum = addStr === "-" ? 0 : Number(addStr);
        const dNum = delStr === "-" ? 0 : Number(delStr);
        if (!Number.isNaN(aNum)) added += aNum;
        if (!Number.isNaN(dNum)) deleted += dNum;

        changedPaths.push(filePath);
      });

    if (pathBase && added === 0 && deleted === 0 && changedPaths.length === 0) {
      continue;
    }

    const timestampHours = (authorTimeSec - firstTs) / 3600;

    const deltaSeconds =
      lastIncludedAuthorSec == null ? 0 : authorTimeSec - lastIncludedAuthorSec;

    const deltaLabel =
      lastIncludedAuthorSec == null ? "start" : formatDeltaSeconds(deltaSeconds);

    lastIncludedAuthorSec = authorTimeSec;

    result.push({
      idx: result.length,
      sha,
      authorTimeSec,
      timestampHours,
      deltaSeconds,
      deltaLabel,
      linesAdded: added,
      linesDeleted: deleted,
      changedPaths,
      codeSusIndex: "",
      codeSusReasons: [],
      burstSections: [],
    });
  }

  const susBySha = computeCopyPasteSus(result);
  for (const c of result) {
    const sus = susBySha.get(c.sha) || { codeSusIndex: "", reasons: [] };
    c.codeSusIndex = sus.codeSusIndex;
    c.codeSusReasons = sus.reasons;
  }

  if (pathBase) {
    for (let i = 1; i < result.length; i++) {
      const cur = result[i];
      if (cur?.codeSusIndex !== "Super High") continue;

      const prev = result[i - 1];
      const filenameBase = pathBase;

      const curPath = chooseFilePathForCommit(cur, filenameBase);
      const prevPath = chooseFilePathForCommit(prev, filenameBase);
      const filePath = curPath || prevPath || filenameBase;

      try {
        const newCode = await runGit(repoDir, ["show", `${cur.sha}:${filePath}`]);
        let oldCode = "";
        try {
          oldCode = await runGit(repoDir, ["show", `${prev.sha}:${filePath}`]);
        } catch {
          oldCode = "";
        }

        const addedIdx = computeAddedLineIndices(oldCode, newCode);
        const ranges = indicesToRanges(addedIdx);
        cur.burstSections = ranges;
      } catch {
        cur.burstSections = [];
      }
    }
  }

  gitCommitsCache.set(cacheKey, { headSha, commits: result });
  if (gitCommitsCache.size > MAX_SIM_CACHE_ENTRIES) {
    const firstKey = gitCommitsCache.keys().next().value;
    gitCommitsCache.delete(firstKey);
  }

  return result;
}

async function computeBurstMaxDeltaPPForStudent({
  repoDir,
  assignment,
  student,
  configuredFiles,
  exclude,
  ext,
}) {
  let burstMaxDeltaPP = 0;
  let preBurstSimilarity = null;
  let hasCopyPasteBurstJump10pp = 0;

  for (const { file: filenameBase, methods } of configuredFiles) {
    if (!methods || !methods.length) continue;

    const variants = loadSolutionVariantObjects(assignment, filenameBase);
    if (!variants.length) continue;

    let commits = [];
    try {
      commits = await getCommitsForFile(
        assignment,
        student,
        filenameBase,
        exclude,
        ext
      );
    } catch {
      continue;
    }

    if (!Array.isArray(commits) || commits.length < 2) continue;

    let prevSim = null;

    for (let i = 0; i < commits.length; i++) {
      const c = commits[i];
      const filePath = chooseFilePathForCommit(c, filenameBase);

      let studentCode = "";
      try {
        studentCode = await runGit(repoDir, ["show", `${c.sha}:${filePath}`]);
      } catch {
        prevSim = null;
        continue;
      }

      let sim = null;
      try {
        const simBest = await runPythonSimilarityBestOf(studentCode, variants, methods);
        sim =
          typeof simBest?.probability_of_success === "number"
            ? simBest.probability_of_success
            : null;
      } catch {
        sim = null;
      }

      if (
        c?.codeSusIndex === "Super High" &&
        typeof sim === "number" &&
        typeof prevSim === "number"
      ) {
        const delta = sim - prevSim;

        if (delta > burstMaxDeltaPP) {
          burstMaxDeltaPP = delta;
          preBurstSimilarity = prevSim;
        }

        if (delta >= 10) {
          hasCopyPasteBurstJump10pp = 1;
          return {
            burstMaxDeltaPP,
            preBurstSimilarity,
            hasCopyPasteBurstJump10pp,
          };
        }
      }

      prevSim = typeof sim === "number" ? sim : null;
    }
  }

  return { burstMaxDeltaPP, preBurstSimilarity, hasCopyPasteBurstJump10pp };
}

async function syncAllOnce() {
  const startedAt = Date.now();
  const students = await listDirs(UPLOADS_ROOT);

  let updated = 0;
  let errors = 0;

  const tasks = [];
  for (const student of students) {
    for (const assignment of ASSIGNMENTS) {
      tasks.push({ student, assignment });
    }
  }

  let idx = 0;
  const workers = new Array(Math.max(1, SYNC_CONCURRENCY))
    .fill(0)
    .map(async () => {
      while (idx < tasks.length) {
        const cur = tasks[idx++];
        try {
          const r = await syncOneStudentAssignment(cur);
          if (r.changed) {
            updated += 1;
            console.log(
              `[sync] updated ${cur.assignment}/${cur.student} (${r.zipCount} zips)`
            );

            enqueueCompute({
              assignment: cur.assignment,
              student: cur.student,
              kind: "similarity",
              reason: "zip_changed",
            });
            enqueueCompute({
              assignment: cur.assignment,
              student: cur.student,
              kind: "review",
              reason: "zip_changed",
            });
          }
        } catch (e) {
          errors += 1;
          console.error(
            `[sync] ERROR ${cur.assignment}/${cur.student}:`,
            e?.message || e
          );
        }
      }
    });

  await Promise.all(workers);

  const ms = Date.now() - startedAt;
  console.log(
    `[sync] done total=${tasks.length} updated=${updated} errors=${errors} took=${ms}ms`
  );
}

app.post("/api/sync", async (req, res) => {
  try {
    await syncAllOnce();
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ ok: false, error: e?.message || String(e) });
  }
});


app.get("/api/progress", async (req, res) => {
  const assignment = (req.query.assignment || "").trim();
  if (!assignment) return res.status(400).json({ error: "Missing assignment" });

  const prog =
    progressByAssignment.get(assignment) || {
      total: 0,
      done: 0,
      phase: "idle",
      startedAtIso: null,
      lastUpdateIso: null,
    };

  res.json({
    assignment,
    ...prog,
    queueDepth: computeQueue.length,
  });
});

app.get("/api/updates", async (req, res) => {
  const assignment = (req.query.assignment || "").trim();
  const since = (req.query.since || "").trim();

  if (!assignment) return res.status(400).json({ error: "Missing assignment" });

  let sinceMs = 0;
  if (since) {
    const ms = Date.parse(since);
    sinceMs = Number.isFinite(ms) ? ms : 0;
  }

  const simByStudent = new Map();
  const reviewByStudent = new Map();

  let returned = 0;

  for (let i = updateLog.length - 1; i >= 0; i--) {
    const u = updateLog[i];
    if (u.assignment !== assignment) continue;

    const t = Date.parse(u.tsIso);
    if (Number.isFinite(t) && t <= sinceMs) break;

    const cacheKey = `${assignment}:${u.student}`;

    if (u.kind === "similarity") {
      if (!simByStudent.has(u.student)) {
        const entry = summaryCache.similarity.get(cacheKey);
        if (entry?.item) simByStudent.set(u.student, entry.item);
      }
    } else if (u.kind === "review") {
      if (!reviewByStudent.has(u.student)) {
        const entry = summaryCache.review.get(cacheKey);
        if (entry?.item) reviewByStudent.set(u.student, entry.item);
      }
    }

    returned++;
    if (returned >= UPDATES_MAX_RETURN) break;
  }

  res.json({
    assignment,
    serverTime: new Date().toISOString(),
    similarity: Array.from(simByStudent.values()),
    review: Array.from(reviewByStudent.values()),
  });
});

app.get("/api/health", (req, res) => {
  res.json({
    ok: true,
    time: new Date().toISOString(),
    rootDir: ROOT_DIR,
    solutionsRoot: SOLUTIONS_ROOT,
    uploadsRoot: UPLOADS_ROOT,
    workRoot: WORK_ROOT,
    assignments: ASSIGNMENTS,
    syncIntervalSec: SYNC_INTERVAL_SEC,
    maxSimCacheEntries: MAX_SIM_CACHE_ENTRIES,
  });
});

app.get("/api/assignments", (req, res) => {
  res.json({ assignments: ASSIGNMENTS });
});

app.get("/api/due-dates", (req, res) => {
  res.json({ dueDates: DUE_DATES });
});

app.get("/api/history/:student", async (req, res) => {
  try {
    const student = (req.params.student || "").trim();
    if (!student) return res.status(400).json({ error: "Missing student" });
    const history = await getStudentHistory(student);
    res.json({ student, history });
  } catch (e) {
    res.status(500).json({ error: e?.message || String(e) });
  }
});

app.get("/api/summaries/:student/:assignment", async (req, res) => {
  try {
    const student = (req.params.student || "").trim();
    const assignment = (req.params.assignment || "").trim();
    if (!student || !assignment) return res.status(400).json({ error: "Missing student or assignment" });
    const summaries = await getSummaries(student, assignment);
    res.json({ student, assignment, summaries });
  } catch (e) {
    res.status(500).json({ error: e?.message || String(e) });
  }
});

app.post("/api/summaries/:student/:assignment/:sha", async (req, res) => {
  try {
    const student = (req.params.student || "").trim();
    const assignment = (req.params.assignment || "").trim();
    const sha = (req.params.sha || "").trim();
    const { summary } = req.body || {};
    if (!student || !assignment || !sha || !summary) {
      return res.status(400).json({ error: "Missing student, assignment, sha, or summary" });
    }
    await setSummary(student, assignment, sha, summary);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e?.message || String(e) });
  }
});

app.get("/api/students", async (req, res) => {
  try {
    const assignment = (req.query.assignment || "").trim();
    if (!assignment) return res.status(400).json({ error: "Missing assignment" });
    if (assignment.includes(".."))
      return res.status(400).json({ error: "Invalid assignment" });

    const students = await listStudentsForAssignment(assignment);
    res.json({ students });
  } catch (err) {
    console.error("STUDENTS_ERROR:", err);
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/files", async (req, res) => {
  try {
    const assignment = (req.query.assignment || "").trim();
    const student = (req.query.student || "").trim();
    const ext = (req.query.ext || "").trim().toLowerCase();

    if (!assignment || !student)
      return res.status(400).json({ error: "Missing assignment or student" });
    if (assignment.includes("..") || student.includes(".."))
      return res.status(400).json({ error: "Invalid parameters" });

    const repoDir = resolveRepoDir(assignment, student);
    const base = repoDir || workDirFor(assignment, student);

    if (!base) return res.status(400).json({ error: "Invalid path" });
    if (!fs.existsSync(base) || !fs.statSync(base).isDirectory()) {
      return res.status(404).json({
        error: "Student directory not found (not extracted yet?)",
        dirTried: base,
      });
    }

    let files = await listFilesRecursiveWithZips(base);
    if (ext) {
      const dotExt = `.${ext.replace(/^\./, "")}`;
      files = files.filter((n) => n.toLowerCase().endsWith(dotExt));
    }

    res.json({ files, dir: base });
  } catch (err) {
    console.error("FILES_ROUTE_ERROR:", err);
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/file", async (req, res) => {
  try {
    const assignment = (req.query.assignment || "").trim();
    const student = (req.query.student || "").trim();
    const name = (req.query.name || "").trim();

    if (!assignment || !student || !name)
      return res
        .status(400)
        .json({ error: "Missing assignment, student, or name" });
    if ([assignment, student, name].some((v) => v.includes("..")))
      return res.status(400).json({ error: "Invalid parameters" });

    const repoDir = resolveRepoDir(assignment, student);
    const base = repoDir || workDirFor(assignment, student);
    if (!base) return res.status(400).json({ error: "Invalid path" });

    if (name.startsWith("ZIP:")) {
      const without = name.substring(4);
      const firstSlash = without.indexOf("/");
      if (firstSlash === -1)
        return res.status(400).json({ error: "Invalid ZIP path format" });
      const zipRel = without.substring(0, firstSlash);
      const entryPath = without.substring(firstSlash + 1);

      const zipAbs = safeJoin(base, zipRel);
      if (!zipAbs || !fs.existsSync(zipAbs)) {
        return res.status(404).json({ error: "ZIP not found", zipRel, zipAbs });
      }

      try {
        const zip = new AdmZip(zipAbs);
        const entry = zip.getEntry(entryPath);
        if (!entry)
          return res.status(404).json({ error: "File not in ZIP", entryPath });
        res.setHeader("Content-Type", "text/plain; charset=utf-8");
        return res.send(zip.readAsText(entry));
      } catch (e) {
        return res.status(500).json({ error: e.message });
      }
    }

    const fileAbs = safeJoin(base, name);
    if (!fileAbs || !fs.existsSync(fileAbs) || !fs.statSync(fileAbs).isFile()) {
      return res.status(404).json({ error: "File not found", file: name });
    }

    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    const stream = fs.createReadStream(fileAbs);
    stream.on("error", (err) => {
      console.error(err);
      if (!res.headersSent) res.status(500).json({ error: err.message });
    });
    stream.pipe(res);
  } catch (err) {
    console.error("FILE_ROUTE_ERROR:", err);
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/git/commits", async (req, res) => {
  try {
    const assignment = (req.query.assignment || "").trim();
    const student = (req.query.student || "").trim();
    const pathBase = (req.query.pathBase || "").trim();
    const excludeParam = (req.query.exclude || "").trim();
    const ext = (req.query.ext || "").trim();

    const result = await getCommitsForFile(
      assignment,
      student,
      pathBase,
      excludeParam,
      ext
    );
    res.json(result);
  } catch (e) {
    console.error("GIT_COMMITS_ERROR:", e);
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/git/fileVersion", async (req, res) => {
  try {
    const assignment = (req.query.assignment || "").trim();
    const student = (req.query.student || "").trim();
    const sha = (req.query.sha || "").trim();
    const filePath = (req.query.path || "").trim();

    if (!assignment || !student || !sha || !filePath) {
      return res
        .status(400)
        .json({ error: "Missing assignment, student, sha, or path" });
    }

    const repoDir = resolveRepoDir(assignment, student);
    if (!repoDir)
      return res
        .status(404)
        .json({ error: "Repo not found for student/assignment" });

    const showOut = await runGit(repoDir, ["show", `${sha}:${filePath}`]);
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.send(showOut);
  } catch (e) {
    console.error("GIT_FILE_VERSION_ERROR:", e);
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/similarity/per-commit", async (req, res) => {
  const { assignment, student, filenameBase, methods: clientMethods, commits } =
    req.body || {};
  if (!assignment || !student || !filenameBase || !commits) {
    return res.status(400).json({ error: "Missing fields" });
  }

  const methods = Array.isArray(clientMethods) ? clientMethods : [];
  if (!methods.length) return res.json({ results: [] });

  const variants = loadSolutionVariantObjects(assignment, filenameBase);
  if (!variants.length) {
    return res.status(500).json({
      error: `No solution variants for ${filenameBase} at ${getSolutionBasePath(
        assignment,
        filenameBase
      )}`,
    });
  }

  const solFp = solutionVariantsFingerprint(variants);
  const methFp = methodsFingerprint(methods);

  const repoDir = resolveRepoDir(assignment, student);
  if (!repoDir) {
    return res
      .status(404)
      .json({ error: "Repo not found for student/assignment" });
  }

  const arr = Array.isArray(commits) ? commits : [];
  console.log(
    `[per-commit-sim] start assignment=${assignment} student=${student} file=${filenameBase} commits=${arr.length}`
  );

  const results = [];
  let done = 0;

  for (const commit of arr) {
    const { sha, timestampHours, changedPaths } = commit;

    let filePath = filenameBase;
    if (Array.isArray(changedPaths) && changedPaths.length) {
      const found = changedPaths.find((p) => path.basename(p) === filenameBase);
      if (found) filePath = found;
    }

    done += 1;
    console.log(
      `[per-commit-sim] ${student} ${filenameBase} (${done}/${arr.length}) sha=${sha}`
    );

    let studentCode = "";
    try {
      studentCode = await runGit(repoDir, ["show", `${sha}:${filePath}`]);
    } catch (e) {
      results.push({
        sha,
        timestampHours,
        filePath,
        error: `File not found at this commit: ${e.message}`,
        probability: null,
        pass: {},
        fail: {},
      });
      continue;
    }

    try {
      const perCommitKey = `${assignment}:${student}:${filenameBase}:${sha}:${filePath}:${solFp}:${methFp}`;
      const cached = similarityPerCommitCache.get(perCommitKey);
      if (cached) {
        results.push(cached);
        continue;
      }

      const simBest = await runPythonSimilarityBestOf(
        studentCode,
        variants,
        methods
      );
      if (!simBest)
        throw new Error("No valid solution variant produced a similarity score");

      const row = {
        sha,
        timestampHours,
        filePath,
        probability: simBest.probability_of_success,
        pass: simBest.pass,
        fail: simBest.fail,
        stub_a: simBest.stub_a,
        stub_b: simBest.stub_b,
        body_len_a: simBest.body_len_a,
        body_len_b: simBest.body_len_b,
        bestSolutionVariant: simBest._variantName || null,
      };

      cacheSet(similarityPerCommitCache, perCommitKey, row);
      results.push(row);
    } catch (e) {
      results.push({
        sha,
        timestampHours,
        filePath,
        error: `Python similarity failed: ${String(e)}`,
        probability: null,
        pass: {},
        fail: {},
      });
    }
  }

  console.log(
    `[per-commit-sim] done assignment=${assignment} student=${student} file=${filenameBase} results=${results.length}`
  );
  res.json({ results });
});

app.post("/api/review/per-commit", async (req, res) => {
  const { assignment, student, filenameBase, commits } = req.body || {};
  if (!assignment || !student || !filenameBase || !commits) {
    return res.status(400).json({ error: "Missing fields" });
  }

  const repoDir = resolveRepoDir(assignment, student);
  if (!repoDir)
    return res
      .status(404)
      .json({ error: "Repo not found for student/assignment" });

  const arr = Array.isArray(commits) ? commits : [];
  console.log(
    `[per-commit-review] start assignment=${assignment} student=${student} file=${filenameBase} commits=${arr.length}`
  );

  const results = [];
  let done = 0;

  for (const commit of arr) {
    const { sha, timestampHours, changedPaths } = commit;

    let filePath = filenameBase;
    if (Array.isArray(changedPaths) && changedPaths.length) {
      const found = changedPaths.find((p) => path.basename(p) === filenameBase);
      if (found) filePath = found;
    }

    done += 1;
    console.log(
      `[per-commit-review] ${student} ${filenameBase} (${done}/${arr.length}) sha=${sha}`
    );

    let code = "";
    try {
      code = await runGit(repoDir, ["show", `${sha}:${filePath}`]);
    } catch (e) {
      results.push({
        sha,
        timestampHours,
        filePath,
        reviewProbability: null,
        reviewSections: [],
        error: `File not found at this commit: ${e.message}`,
      });
      continue;
    }

    let reviewResult = null;
    try {
      reviewResult = await runCodeReview(code);
    } catch (e) {
      results.push({
        sha,
        timestampHours,
        filePath,
        reviewProbability: null,
        reviewSections: [],
        error: `Code review failed: ${String(e?.message || e)}`,
      });
      continue;
    }

    if (!reviewResult) {
      results.push({
        sha,
        timestampHours,
        filePath,
        reviewProbability: 0,
        reviewSections: [],
      });
      continue;
    }

    const findings = Array.isArray(reviewResult.findings)
      ? reviewResult.findings
      : [];
    const mapped = mapSnippetsToLineRanges(code, findings);

    const reviewSections = mapped.map((m) => ({
      kind: "review",
      startLine: Number(m.startLine || m.start || 0),
      endLine: Number(m.endLine || m.end || 0),
      snippet: m.snippet || "",
      reason: m.reason || m.explanation || "",
      modelExplanation: m.modelExplanation || reviewResult.explanation || "",
      policy: m.policy || m.category || "",
    }));

    const reviewProbability = mapped.length ? Number(reviewResult.probability || 0) : 0;

    results.push({
      sha,
      timestampHours,
      filePath,
      reviewProbability: Number.isFinite(reviewProbability) ? reviewProbability : 0,
      reviewSections,
      findingCount: findings.length,
    });
  }

  console.log(
    `[per-commit-review] done assignment=${assignment} student=${student} file=${filenameBase} results=${results.length}`
  );
  res.json({ results });
});

function similarityPlaceholder(assignment, student) {
  return {
    assignment,
    student,
    status: "updating",
    averageSimilarity: null,
    totalActiveMinutes: 0,
    maxSessionMinutes: 0,
    longSessionPresent_0_or_1: 0,
    longSessionCount: 0,
    burstMaxDeltaPP: 0,
    copyPasteImproved10pp: 0,
    struggling: 0,
    struggleType: "updating",
    fileCount: getConfiguredFiles(assignment).length,
    filesWithData: 0,
    errorMessage: null,
  };
}

function reviewPlaceholder(assignment, student) {
  return {
    assignment,
    student,
    status: "updating",
    reviewProbability: null,
    reviewFlag: false,
    burstFlag: false,
    findingCount: 0,
    errorMessage: null,
  };
}

app.get("/api/similarity/summary", async (req, res) => {
  const assignment = (req.query.assignment || "").trim();
  if (!assignment) return res.status(400).json({ error: "Missing assignment" });

  const students = await listStudentsForAssignment(assignment);

  const items = students.map((student) => {
    const key = `${assignment}:${student}`;
    const cached = summaryCache.similarity.get(key);
    if (cached?.item) return cached.item;
    return similarityPlaceholder(assignment, student);
  });

  res.json({
    assignment,
    items,
    totalStudents: items.length,
    processedStudents: items.filter((x) => x.status !== "updating").length,
  });
});

app.get("/api/review/summary", async (req, res) => {
  const assignment = (req.query.assignment || "").trim();
  if (!assignment) return res.status(400).json({ error: "Missing assignment" });

  const students = await listStudentsForAssignment(assignment);

  const items = students.map((student) => {
    const key = `${assignment}:${student}`;
    const cached = summaryCache.review.get(key);
    if (cached?.item) return cached.item;
    return reviewPlaceholder(assignment, student);
  });

  res.json({ assignment, items, totalStudents: items.length });
});

// per-student small endpoints (UI uses these to avoid pulling full summary)
app.get("/api/similarity/student", async (req, res) => {
  const assignment = (req.query.assignment || "").trim();
  const student = (req.query.student || "").trim();
  if (!assignment || !student)
    return res.status(400).json({ error: "Missing assignment or student" });

  const key = `${assignment}:${student}`;
  const cached = summaryCache.similarity.get(key);
  if (cached?.item) return res.json(cached.item);

  // best-effort enqueue if not computed yet (won't duplicate)
  enqueueCompute({ assignment, student, kind: "similarity", reason: "on_demand" });
  res.json(similarityPlaceholder(assignment, student));
});

app.get("/api/review/student", async (req, res) => {
  const assignment = (req.query.assignment || "").trim();
  const student = (req.query.student || "").trim();
  if (!assignment || !student)
    return res.status(400).json({ error: "Missing assignment or student" });

  const key = `${assignment}:${student}`;
  const cached = summaryCache.review.get(key);
  if (cached?.item) return res.json(cached.item);

  enqueueCompute({ assignment, student, kind: "review", reason: "on_demand" });
  res.json(reviewPlaceholder(assignment, student));
});

try {
  const routes = app._router?.stack
    ?.filter((l) => l.route)
    ?.map((l) => Object.keys(l.route.methods)[0].toUpperCase() + " " + l.route.path);
  console.log("ROUTES:", routes);
} catch (e) {
  console.log("ROUTES: <failed to enumerate>", e?.message || e);
}

(async () => {
  try {
    await ensureDir(WORK_ROOT);
    await syncAllOnce();

    startComputeWorkers();
    await enqueueInitialSweep();

    startSummaryWorker();
    setTimeout(
      () => enqueueAllSummaries().catch((e) => console.error("[summary] enqueueAll error:", e?.message)),
      5000
    );
  } catch (e) {
    console.error("initial sync/compute error:", e?.message || e);
  }

  setInterval(() => {
    syncAllOnce().catch((e) =>
      console.error("sync interval error:", e?.message || e)
    );
  }, Math.max(5, SYNC_INTERVAL_SEC) * 1000);
})();

app.listen(PORT, () => {
  console.log(
    `[pensieve-api] listening on http://127.0.0.1:${PORT}\n` +
      `ROOT_DIR:      ${ROOT_DIR}\n` +
      `SOLUTIONS_ROOT:${SOLUTIONS_ROOT}\n` +
      `UPLOADS_ROOT:  ${UPLOADS_ROOT}\n` +
      `WORK_ROOT:     ${WORK_ROOT}\n` +
      `ASSIGNMENTS:   ${ASSIGNMENTS.join(",")}\n` +
      `SYNC_INTERVAL: ${SYNC_INTERVAL_SEC}s\n` +
      `SSO reqd:      ${REQUIRE_SSO}\n` +
      `LLM key:       ${process.env.LLM_API_KEY ? "set" : "NOT set"}`
  );
});
