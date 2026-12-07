import { useParams } from "react-router-dom";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  listFiles,
  fetchFileText,
  gitCommits,
  gitFileVersion,
  __debugBaseAndToken,
  getCommitSummaries,
} from "../domain/services/bridgeApi";

import { Prism as SyntaxHighlighter } from "react-syntax-highlighter";
import { vscDarkPlus } from "react-syntax-highlighter/dist/esm/styles/prism";
import CommitGraph from "../components/CommitGraph";

const POLL_INTERVAL_MS = 10000; 

const asArray = (v) => (Array.isArray(v) ? v : []);
const onlyCpp = (name) => String(name || "").toLowerCase().endsWith(".cpp");
const prettyName = (f) => String(f || "").replace(/^ZIP:/, "").split(/[\\/]/).pop();
const baseName = prettyName;

function normalizeFiles(files) {
  return asArray(files)
    .flatMap((f) => {
      if (typeof f === "string") return [f];
      if (f && typeof f === "object") {
        if (typeof f.path === "string") return [f.path];
        if (typeof f.filepath === "string") return [f.filepath];
        if (typeof f.fullPath === "string") return [f.fullPath];
        if (typeof f.name === "string") return [f.name];
      }
      return [];
    })
    .filter(Boolean);
}

function formatSessionLabel(deltaSeconds, deltaLabel) {
  if (!Number.isFinite(deltaSeconds) || deltaSeconds <= 0) return "start";
  const mins = deltaSeconds / 60;
  const pretty = String(deltaLabel || "").trim() || `${Math.round(mins)}m`;
  if (mins > 30) return `break: ${pretty}`;
  return `active session: ${pretty}`;
}

function computeAddedLineIndices(oldText, newText) {
  const oldLines = (oldText || "").split("\n");
  const newLines = (newText || "").split("\n");
  const m = oldLines.length;
  const n = newLines.length;
  if (m === 0) return newLines.map((_, i) => i);
  if (n === 0) return [];

  const dp = Array.from({ length: m + 1 }, () => new Int32Array(n + 1));
  for (let i = m - 1; i >= 0; i--) {
    const row = dp[i];
    const next = dp[i + 1];
    for (let j = n - 1; j >= 0; j--) {
      if (oldLines[i] === newLines[j]) row[j] = next[j + 1] + 1;
      else if (next[j] >= row[j + 1]) row[j] = next[j];
      else row[j] = row[j + 1];
    }
  }

  const added = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (oldLines[i] === newLines[j]) { i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) i++;
    else { added.push(j); j++; }
  }
  while (j < n) added.push(j++);
  return added;
}

function isValidFileForAssignment(assignment, filePath) {
  // EXAMPLE — replace with your own course's assignment/file configuration.
  const METHODS_BY_ASSIGNMENT_AND_FILE = {
    A1Example: { "file1.cpp": true, "file2.cpp": true },
  };
  const byAssignment = METHODS_BY_ASSIGNMENT_AND_FILE[assignment] || {};
  const base = baseName(filePath || "");
  return Object.keys(byAssignment).some((f) => f.toLowerCase() === base.toLowerCase());
}

export default function OHDashboard() {
  const { assignment, student } = useParams();

  const [files, setFiles] = useState([]);
  const [file, setFile] = useState("");
  const [code, setCode] = useState("");

  const [commits, setCommits] = useState([]);
  const [selectedCommitIdx, setSelectedCommitIdx] = useState(null);
  const [addedLineIndices, setAddedLineIndices] = useState([]);

  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState("");

  // summaries keyed by sha — fetched from backend cache, updated by polling
  const [summaries, setSummaries] = useState({});
  const [summaryLoading, setSummaryLoading] = useState(false);

  const dbg = __debugBaseAndToken();
  const summaryRefs = useRef({});
  const pollRef = useRef(null);

  // load file list
  useEffect(() => {
    if (!assignment || !student) return;
    let alive = true;
    (async () => {
      setLoading(true);
      setErr("");
      try {
        const res = await listFiles(assignment, student);
        if (!alive) return;
        const arr = normalizeFiles(res?.files)
          .filter(onlyCpp)
          .filter((f) => isValidFileForAssignment(assignment, f));
        setFiles(arr);
        setFile((cur) => (arr.includes(cur) ? cur : arr[0] || ""));
      } catch (e) {
        if (!alive) return;
        setErr(e?.message || String(e));
        setFiles([]);
        setFile("");
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => { alive = false; };
  }, [assignment, student]);

  // load file text
  useEffect(() => {
    if (!assignment || !student || !file) { setCode(""); return; }
    let alive = true;
    (async () => {
      setLoading(true);
      setErr("");
      try {
        const txt = await fetchFileText(assignment, student, file);
        if (!alive) return;
        setCode(txt ?? "");
        setAddedLineIndices([]);
        setSelectedCommitIdx(null);
      } catch (e) {
        if (!alive) return;
        setErr(e?.message || String(e));
        setCode("");
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => { alive = false; };
  }, [assignment, student, file]);

  useEffect(() => {
    if (!assignment || !student || !file) { setCommits([]); return; }
    let alive = true;
    (async () => {
      try {
        const pathBase = baseName(file);
        const exclude = "build/,output/,.qtc_clangd/,.git/";
        const cArr = await gitCommits(assignment, student, pathBase, exclude, "cpp");
        if (!alive) return;
        const arr = asArray(cArr);
        setCommits(arr);
        if (arr.length > 0) loadCommitVersion(arr.length - 1, arr);
        else { setSelectedCommitIdx(null); setAddedLineIndices([]); }
      } catch {
        if (alive) { setCommits([]); setSelectedCommitIdx(null); setAddedLineIndices([]); }
      }
    })();
    return () => { alive = false; };
  }, [assignment, student, file]);

  const fetchSummaries = async (commits) => {
    if (!assignment || !student) return;
    try {
      const res = await getCommitSummaries(student, assignment);
      if (!res?.summaries) return;
      const fetched = res.summaries;
      setSummaries((prev) => {
        const allSame = Object.keys(fetched).every((k) => prev[k] === fetched[k]);
        return allSame ? prev : { ...prev, ...fetched };
      });
      const missing = (commits || []).filter((c, idx) => idx > 0 && !fetched[c.sha]);
      setSummaryLoading(missing.length > 0);
    } catch {}
  };

  useEffect(() => {
    if (!assignment || !student || !commits.length) return;

    if (pollRef.current) clearInterval(pollRef.current);

    fetchSummaries(commits);

    pollRef.current = setInterval(() => fetchSummaries(commits), POLL_INTERVAL_MS);

    return () => {
      if (pollRef.current) clearInterval(pollRef.current);
    };
  }, [commits, assignment, student]);

  async function loadCommitVersion(idx, commitsArray = commits) {
    const arr = asArray(commitsArray);
    const commit = arr[idx];
    if (!commit || !assignment || !student || !file) return;

    try {
      const sha = commit.sha;
      const targetBase = baseName(file);
      let filePath = asArray(commit.changedPaths).find((p) => baseName(p) === targetBase) || targetBase;
      const newCode = await gitFileVersion(assignment, student, sha, filePath);
      let oldCode = "";
      // commits is oldest-first; the previous commit chronologically lives
      // at idx - 1.
      if (idx > 0) {
        try { oldCode = await gitFileVersion(assignment, student, arr[idx - 1].sha, filePath); } catch {}
      }
      const addedIndices = computeAddedLineIndices(oldCode, newCode);
      setCode(newCode);
      setSelectedCommitIdx(idx);
      setAddedLineIndices(addedIndices);
      setTimeout(() => {
        summaryRefs.current[sha]?.scrollIntoView({ behavior: "smooth", block: "start" });
      }, 100);
    } catch {
      setAddedLineIndices([]);
      setSelectedCommitIdx(idx);
    }
  }

  const selectedCommit = useMemo(() => {
    if (selectedCommitIdx == null) return null;
    return commits?.[selectedCommitIdx] || null;
  }, [commits, selectedCommitIdx]);

  return (
    <div className="p-6">
      {err ? (
        <div className="mb-4 text-sm text-rose-700 bg-rose-50 border border-rose-200 rounded-lg p-3">{err}</div>
      ) : null}

      <div className="mb-4 flex items-center gap-3">
        <select
          value={file}
          onChange={(e) => setFile(e.target.value)}
          className="w-80 py-2 px-3 rounded-lg border border-gray-200 dark:border-neutral-700"
        >
          {files.map((f) => (
            <option key={f} value={f}>{prettyName(f)}</option>
          ))}
        </select>
        {loading ? <span className="text-xs text-gray-500">loading…</span> : null}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-[300px_minmax(0,1.5fr)_minmax(0,1.2fr)] gap-4">
        {/* Commit list */}
        <div className="border rounded-xl p-3 max-h-[520px] overflow-auto">
          <ul className="text-xs">
            {commits.map((c, idx) => {
              const isSel = idx === selectedCommitIdx;
              return (
                <li key={c.sha}>
                  <button
                    onClick={() => loadCommitVersion(idx)}
                    className={
                      "w-full text-left px-2 py-2 rounded-md mb-1 border " +
                      (isSel ? "bg-blue-100 border-blue-300" : "border-transparent hover:bg-gray-100")
                    }
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium">Commit #{idx}</span>
                      <span className="text-[10px] text-gray-600">
                        {formatSessionLabel(Number(c?.deltaSeconds ?? 0), c?.deltaLabel)}
                      </span>
                    </div>
                    <div className="mt-1 flex items-center justify-between gap-2">
                      <span className="text-[10px] text-gray-600">
                        +{c.linesAdded || 0} / -{c.linesDeleted || 0}
                      </span>
                      <span className="text-[10px] text-gray-600">
                        {(c.timestampHours ?? 0).toFixed(1)}h
                      </span>
                    </div>
                    {summaries[c.sha] ? (
                      <span className="mt-1 inline-block text-[10px] text-emerald-600">✓ summarized</span>
                    ) : idx > 0 && summaryLoading ? (
                      <span className="mt-1 inline-block text-[10px] text-gray-400">generating…</span>
                    ) : null}
                  </button>
                </li>
              );
            })}
          </ul>
        </div>

        {/* Code viewer */}
        <div className="bg-[#0B1020] rounded-xl p-3 h-[520px] overflow-y-auto overflow-x-hidden">
          <SyntaxHighlighter
            language="cpp"
            style={vscDarkPlus}
            showLineNumbers
            wrapLines
            codeTagProps={{ style: { whiteSpace: "pre-wrap", wordBreak: "break-word" } }}
            lineProps={(lineNumber) => {
              const idx0 = lineNumber - 1;
              const isAdded = addedLineIndices.includes(idx0);
              if (isAdded) return { style: { backgroundColor: "rgba(7,153,244,0.18)" } };
              return {};
            }}
            customStyle={{ margin: 0, background: "transparent", fontSize: "13px" }}
          >
            {code}
          </SyntaxHighlighter>
        </div>

        {/* Method progression graph */}
        <div className="border rounded-xl p-4 h-[520px] overflow-hidden">
          <CommitGraph commits={commits} summaries={summaries} loading={summaryLoading} />
        </div>
      </div>

      <div className="mt-2 text-xs opacity-50 hidden">
        BASE: {dbg.base} · TOKEN set: {String(dbg.tokenSet)}
      </div>
    </div>
  );
}
