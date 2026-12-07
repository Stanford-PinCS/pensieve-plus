// src/domain/services/bridgeApi.js

const BASE =
  (import.meta.env.VITE_BRIDGE_BASE || "").replace(/\/+$/, "");

const TOKEN = import.meta.env.VITE_BRIDGE_TOKEN || "";

async function jsonGet(path) {
  const url = `${BASE}${path}`;
  const res = await fetch(url, {
    method: "GET",
    headers: {
      ...(TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {}),
    },
  });
  if (!res.ok) {
    let msg = `GET ${path} failed: ${res.status} ${res.statusText}`;
    try {
      const j = await res.json();
      if (j?.error) msg += ` — ${j.error}`;
    } catch {}
    throw new Error(msg);
  }
  return res.json();
}

async function jsonFetch(path, options = {}) {
  const method = (options.method || "GET").toUpperCase();
  const res = await fetch(`${BASE}${path}`, {
    headers: {
      "Content-Type": "application/json",
      ...(TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {}),
    },
    ...options,
  });

  if (!res.ok) {
    let msg = `${method} ${path} failed: ${res.status} ${res.statusText}`;
    try {
      const j = await res.json();
      if (j?.error) msg += ` — ${j.error}`;
    } catch {
      try {
        const text = await res.text();
        if (text) msg += ` — ${text}`;
      } catch {}
    }
    throw new Error(msg);
  }

  return res.json();
}

export const __debugBaseAndToken = () => ({
  base: BASE,
  tokenSet: Boolean(TOKEN),
});

export async function listAssignments() {
  return jsonGet(`/api/assignments`);
}

export async function getDueDates() {
  return jsonGet(`/api/due-dates`);
}

export async function getStudentHistory(student) {
  const q = new URLSearchParams({ student });
  return jsonGet(`/api/history/${encodeURIComponent(student)}`);
}

export async function listStudents(assignment) {
  const q = new URLSearchParams({ assignment });
  return jsonGet(`/api/students?${q.toString()}`);
}

export async function listFiles(assignment, student) {
  const q = new URLSearchParams({ assignment, student, ext: "cpp" });
  return jsonGet(`/api/files?${q.toString()}`);
}

export async function fetchFileText(assignment, student, name) {
  const q = new URLSearchParams({ assignment, student, name });
  const res = await fetch(`${BASE}/api/file?${q.toString()}`, {
    method: "GET",
    headers: {
      ...(TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {}),
    },
  });
  if (!res.ok) {
    throw new Error(`GET /api/file failed: ${res.status} ${res.statusText}`);
  }
  return res.text();
}

export async function gitCommits(
  assignment,
  student,
  pathBase = "",
  exclude = "build/,output/,.qtc_clangd/,.git/",
  ext = ""
) {
  const q = new URLSearchParams({ assignment, student });
  if (pathBase) q.set("pathBase", pathBase);
  if (exclude) q.set("exclude", exclude);
  if (ext) q.set("ext", ext);

  const data = await jsonGet(`/api/git/commits?${q.toString()}`);
  return Array.isArray(data) ? data : [];
}

export async function gitFileVersion(assignment, student, sha, path) {
  const q = new URLSearchParams({ assignment, student, sha, path });
  const res = await fetch(`${BASE}/api/git/fileVersion?${q.toString()}`, {
    method: "GET",
    headers: {
      ...(TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {}),
    },
  });
  if (!res.ok) {
    throw new Error(
      `GET /api/git/fileVersion failed: ${res.status} ${res.statusText}`
    );
  }
  return res.text();
}

export async function gitDiff(assignment, student, sha, prevSha) {
  const q = new URLSearchParams({ assignment, student, sha });
  if (prevSha) q.set("prevSha", prevSha);
  const res = await fetch(`${BASE}/api/git/diff?${q.toString()}`, {
    method: "GET",
    headers: {
      ...(TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {}),
    },
  });
  if (!res.ok) {
    throw new Error(`GET /api/git/diff failed: ${res.status} ${res.statusText}`);
  }
  return res.text();
}

export async function similarityPerCommit(
  assignment,
  student,
  filenameBase,
  methods,
  commits
) {
  return jsonFetch(`/api/similarity/per-commit`, {
    method: "POST",
    body: JSON.stringify({
      assignment,
      student,
      filenameBase,
      methods,
      commits,
    }),
  });
}

export async function getSimilaritySummary(assignment) {
  const q = new URLSearchParams({ assignment });
  return jsonGet(`/api/similarity/summary?${q.toString()}`);
}

export async function getSimilarityStudent(assignment, student) {
  const q = new URLSearchParams({ assignment, student });
  return jsonGet(`/api/similarity/student?${q.toString()}`);
}

export async function getReviewSummary(assignment) {
  const q = new URLSearchParams({ assignment });
  return jsonGet(`/api/review/summary?${q.toString()}`);
}

export async function getReviewStudent(assignment, student) {
  const q = new URLSearchParams({ assignment, student });
  return jsonGet(`/api/review/student?${q.toString()}`);
}

export async function reviewPerCommit(assignment, student, filenameBase, commits) {
  return jsonFetch(`/api/review/per-commit`, {
    method: "POST",
    body: JSON.stringify({
      assignment,
      student,
      filenameBase,
      commits,
    }),
  });
}

export async function getProgress(assignment) {
  const q = new URLSearchParams({ assignment });
  return jsonGet(`/api/progress?${q.toString()}`);
}

export async function getUpdates(assignment, sinceIso) {
  const q = new URLSearchParams({ assignment });
  if (sinceIso) q.set("since", sinceIso);
  return jsonGet(`/api/updates?${q.toString()}`);
}

export async function getCommitSummaries(student, assignment) {
  return jsonGet(`/api/summaries/${encodeURIComponent(student)}/${encodeURIComponent(assignment)}`);
}

export async function saveCommitSummary(student, assignment, sha, summary) {
  return jsonFetch(`/api/summaries/${encodeURIComponent(student)}/${encodeURIComponent(assignment)}/${encodeURIComponent(sha)}`, {
    method: "POST",
    body: JSON.stringify({ summary }),
  });
}