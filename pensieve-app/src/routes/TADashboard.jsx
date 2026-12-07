import { useParams, Link, useSearchParams } from "react-router-dom";
import { useEffect, useMemo, useState } from "react";
import OHDashboard from "./OHDashboard";
import {
  listFiles,
  fetchFileText,
  gitCommits,
  gitFileVersion,
  __debugBaseAndToken,
  similarityPerCommit,
  reviewPerCommit,
  getSimilarityStudent,
  getDueDates,
  getStudentHistory,
} from "../domain/services/bridgeApi";
import { classifyStatus } from "../utils/classifyStatus";

import {
  ResponsiveContainer,
  AreaChart,
  Area,
  XAxis,
  YAxis,
  Tooltip,
  CartesianGrid,
  BarChart,
  Bar,
} from "recharts";

import { Prism as SyntaxHighlighter } from "react-syntax-highlighter";
import { vscDarkPlus } from "react-syntax-highlighter/dist/esm/styles/prism";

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
function hoursMinutes(totalMinutes) {
  if (typeof totalMinutes !== "number" || !Number.isFinite(totalMinutes)) return "—";

  const h = Math.floor(totalMinutes / 60);
  const m = Math.round(totalMinutes % 60);

  if (h > 0 && m > 0) return `${h}h ${m}m`;
  if (h > 0) return `${h}h`;
  return `${m}m`;
}

function formatSessionLabel(deltaSeconds, deltaLabel) {
  if (!Number.isFinite(deltaSeconds) || deltaSeconds <= 0) return "start";

  const mins = deltaSeconds / 60;
  const pretty = String(deltaLabel || "").trim() || `${Math.round(mins)}m`;

  if (mins > 30) return `break: ${pretty}`;
  return `active session: ${pretty}`;
}

function computeAddedLineIndices(oldText, newText) {
  // Proper LCS-based diff. The previous bucket-match greedily paired any
  // identical lines in their first-encountered order, which mis-attributed
  // "added" markers when common lines (`}`, blank lines, etc.) appeared
  // multiple times. LCS picks the alignment that maximizes matches.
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

// EXAMPLE — replace with your own course's assignment/file/method configuration.
const METHODS_BY_ASSIGNMENT_AND_FILE = {
  A1Example: {
    "file1.cpp": ["method1", "method2"],
    "file2.cpp": ["method1", "method2"],
  },
};

function getMethodsFor(assignment, filePath) {
  const byAssignment = METHODS_BY_ASSIGNMENT_AND_FILE[assignment] || {};
  const base = baseName(filePath || "");
  return byAssignment[base] || [];
}

function getValidFilesForAssignment(assignment) {
  const byAssignment = METHODS_BY_ASSIGNMENT_AND_FILE[assignment] || {};
  return Object.keys(byAssignment);
}

function isValidFileForAssignment(assignment, filePath) {
  const validFiles = getValidFilesForAssignment(assignment);
  const base = baseName(filePath || "");
  return validFiles.some((validFile) => validFile.toLowerCase() === base.toLowerCase());
}

export default function TADashboard() {
  const { assignment, student } = useParams();
  const [searchParams, setSearchParams] = useSearchParams();
  const activeTab = searchParams.get("tab") === "oh" ? "oh" : "ta";

  const [files, setFiles] = useState([]);
  const [file, setFile] = useState("");
  const [code, setCode] = useState("");

  const [commits, setCommits] = useState([]);
  const [selectedCommitIdx, setSelectedCommitIdx] = useState(null);
  const [addedLineIndices, setAddedLineIndices] = useState([]);

  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState("");
  const [rawFiles, setRawFiles] = useState(null);

  const [commitSimilarities, setCommitSimilarities] = useState([]);

  const [reviewCommitResults, setReviewCommitResults] = useState([]);
  const [reviewLoading, setReviewLoading] = useState(false);
  const [reviewError, setReviewError] = useState("");

  const [hoverSecIdx, setHoverSecIdx] = useState(null);

  const [assistLoading, setAssistLoading] = useState(false);
  const [assistError, setAssistError] = useState("");
  const [assistInfo, setAssistInfo] = useState(null);
  const [dueDates, setDueDates] = useState({});
  const [studentHistoryData, setStudentHistoryData] = useState({});

  useEffect(() => {
    getDueDates()
      .then((res) => setDueDates(res?.dueDates || {}))
      .catch(() => setDueDates({}));
  }, []);

  useEffect(() => {
    if (!student) return;
    getStudentHistory(student)
      .then((res) => setStudentHistoryData(res?.history || {}))
      .catch(() => setStudentHistoryData({}));
  }, [student]);

  useEffect(() => {
    window.HSStaticMethods?.autoInit?.();
  }, []);

  const dbg = __debugBaseAndToken();

  // ✅ Assistance badge: per-student endpoint (fast, no full-summary fetch)
  useEffect(() => {
    if (!assignment || !student) {
      setAssistInfo(null);
      setAssistError("");
      return;
    }

    let alive = true;

    (async () => {
      setAssistLoading(true);
      setAssistError("");

      try {
        const row = await getSimilarityStudent(assignment, student);
        if (!alive) return;

        if (!row) {
          setAssistInfo(null);
          return;
        }

        setAssistInfo({
          struggleType: String(row?.struggleType || ""),
          averageSimilarity:
            typeof row?.averageSimilarity === "number" ? row.averageSimilarity : null,
          totalActiveMinutes:
            typeof row?.totalActiveMinutes === "number" ? row.totalActiveMinutes : 0,
          lastCommitTimeSec:
            typeof row?.lastCommitTimeSec === "number" ? row.lastCommitTimeSec : null,
          totalCommitCount:
            typeof row?.totalCommitCount === "number" ? row.totalCommitCount : 0,
          burstMaxDeltaPP:
            typeof row?.burstMaxDeltaPP === "number" ? row.burstMaxDeltaPP : 0,
          status: String(row?.status || ""),
        });
      } catch (e) {
        if (!alive) return;
        setAssistInfo(null);
        setAssistError(e?.message || String(e));
      } finally {
        if (alive) setAssistLoading(false);
      }
    })();

    return () => {
      alive = false;
    };
  }, [assignment, student]);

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
        setRawFiles(res?.files ?? null);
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

    return () => {
      alive = false;
    };
  }, [assignment, student]);

  // load file text
  useEffect(() => {
    if (!assignment || !student || !file) {
      setCode("");
      return;
    }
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
        setCommitSimilarities([]);
        setAiCommitResults([]);
        setHoverSecIdx(null);
      } catch (e) {
        if (!alive) return;
        setErr(e?.message || String(e));
        setCode("");
      } finally {
        if (alive) setLoading(false);
      }
    })();

    return () => {
      alive = false;
    };
  }, [assignment, student, file]);

  // commits list
  useEffect(() => {
    if (!assignment || !student || !file) {
      setCommits([]);
      return;
    }
    let alive = true;

    (async () => {
      try {
        const pathBase = baseName(file);
        const exclude = "build/,output/,.qtc_clangd/,.git/";
        const cArr = await gitCommits(assignment, student, pathBase, exclude, "cpp");
        if (!alive) return;
        const arr = asArray(cArr);
        setCommits(arr);
        if (arr.length > 0) {
          loadCommitVersion(arr.length - 1, arr);
        } else {
          setSelectedCommitIdx(null);
          setAddedLineIndices([]);
        }
        setCommitSimilarities([]);
        setAiCommitResults([]);
      } catch {
        if (alive) {
          setCommits([]);
          setSelectedCommitIdx(null);
          setAddedLineIndices([]);
          setCommitSimilarities([]);
          setAiCommitResults([]);
        }
      }
    })();

    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [assignment, student, file]);

  async function loadCommitVersion(idx, commitsArray = commits) {
    const arr = asArray(commitsArray);
    const commit = arr[idx];
    if (!commit || !assignment || !student || !file) return;

    try {
      const sha = commit.sha;
      const targetBase = baseName(file);
      let filePath =
        asArray(commit.changedPaths).find((p) => baseName(p) === targetBase) ||
        targetBase;

      const newCode = await gitFileVersion(assignment, student, sha, filePath);

      let oldCode = "";
      if (idx > 0) {
        try {
          oldCode = await gitFileVersion(assignment, student, arr[idx - 1].sha, filePath);
        } catch { }
      }

      const addedIndices = computeAddedLineIndices(oldCode, newCode);
      setCode(newCode);
      setSelectedCommitIdx(idx);
      setAddedLineIndices(addedIndices);
      setHoverSecIdx(null);
    } catch {
      setAddedLineIndices([]);
      setSelectedCommitIdx(idx);
      setHoverSecIdx(null);
    }
  }

  useEffect(() => {
    if (!assignment || !student || !file || !commits.length) {
      setCommitSimilarities([]);
      return;
    }
    let alive = true;

    (async () => {
      try {
        const methods = getMethodsFor(assignment, file);
        if (!methods.length) {
          setCommitSimilarities([]);
          return;
        }
        const filenameBase = baseName(file);
        const res = await similarityPerCommit(assignment, student, filenameBase, methods, commits);
        if (!alive) return;
        setCommitSimilarities(res?.results || []);
      } catch {
        if (alive) setCommitSimilarities([]);
      }
    })();

    return () => {
      alive = false;
    };
  }, [assignment, student, file, commits]);

  useEffect(() => {
    if (!assignment || !student || !file || !commits.length) {
      setReviewCommitResults([]);
      setReviewError("");
      return;
    }
    let alive = true;

    (async () => {
      setReviewLoading(true);
      setReviewError("");
      try {
        const filenameBase = baseName(file);
        const res = await reviewPerCommit(assignment, student, filenameBase, commits);
        if (!alive) return;
        setReviewCommitResults(res?.results || []);
      } catch (e) {
        if (!alive) return;
        setReviewCommitResults([]);
        setReviewError(e?.message || String(e));
      } finally {
        if (alive) setReviewLoading(false);
      }
    })();

    return () => {
      alive = false;
    };
  }, [assignment, student, file, commits]);

  const similarityBySha = useMemo(() => {
    const m = new Map();
    for (const r of asArray(commitSimilarities)) {
      if (r && r.sha != null && typeof r.probability === "number") {
        // probability_of_success from CodeSimilarity.py is already 0-100
        // but guard against 0-1 range just in case
        const val = r.probability > 1 ? r.probability : r.probability * 100;
        m.set(r.sha, val);
      }
    }
    return m;
  }, [commitSimilarities]);

  const reviewBySha = useMemo(() => {
    const m = new Map();
    for (const r of asArray(reviewCommitResults)) {
      if (r?.sha) m.set(r.sha, r);
    }
    return m;
  }, [reviewCommitResults]);

  const selectedSha = useMemo(() => {
    if (selectedCommitIdx == null) return null;
    return commits?.[selectedCommitIdx]?.sha || null;
  }, [commits, selectedCommitIdx]);

  const selectedCommit = useMemo(() => {
    if (selectedCommitIdx == null) return null;
    return commits?.[selectedCommitIdx] || null;
  }, [commits, selectedCommitIdx]);

  const selectedReview = useMemo(() => {
    if (!selectedSha) return null;
    return reviewBySha.get(selectedSha) || null;
  }, [reviewBySha, selectedSha]);

  const reviewSections = useMemo(() => asArray(selectedReview?.reviewSections), [selectedReview]);

  const reviewLineToSectionIndexes = useMemo(() => {
    const m = new Map(); // lineNumber => [sectionIdx...]
    reviewSections.forEach((sec, idx) => {
      const a = Number(sec?.startLine || 0);
      const b = Number(sec?.endLine || 0);
      if (!a || !b) return;
      for (let ln = a; ln <= b; ln++) {
        const arr = m.get(ln) || [];
        arr.push(idx);
        m.set(ln, arr);
      }
    });
    return m;
  }, [reviewSections]);

  const reviewLineSet = useMemo(() => {
    const s = new Set();
    for (const ln of reviewLineToSectionIndexes.keys()) s.add(ln);
    return s;
  }, [reviewLineToSectionIndexes]);

  const redLineSet = useMemo(() => {
    const s = new Set();
    const secs = asArray(selectedCommit?.burstSections);
    for (const sec of secs) {
      const a = Number(sec?.startLine || 0);
      const b = Number(sec?.endLine || 0);
      if (!a || !b) continue;
      for (let ln = a; ln <= b; ln++) s.add(ln);
    }
    return s;
  }, [selectedCommit]);

  const commitsData = useMemo(() => {
    let running = 0;
    return asArray(commits).map((c, i) => {
      const time = Number(c?.timestampHours ?? i);
      const added = Number(c?.linesAdded ?? 0);
      const deleted = Number(c?.linesDeleted ?? 0);
      const effectiveAdded = i === 0 ? 0 : added;
      const effectiveDeleted = i === 0 ? 0 : deleted;
      const net = effectiveAdded - effectiveDeleted;
      running += net;
      return {
        time,
        linesAdded: added,
        linesDeleted: deleted,
        runningLines: running,
      };
    });
  }, [commits]);

  const diffData = useMemo(
    () =>
      asArray(commits).map((c, i) => ({
        idx: Number(c?.idx ?? i),
        added: i === 0 ? 0 : Number(c?.linesAdded ?? 0),
        deleted: i === 0 ? 0 : Number(c?.linesDeleted ?? 0),
      })),
    [commits]
  );

  const similarityChartData = useMemo(
    () =>
      asArray(commits).map((c, i) => {
        const raw = similarityBySha.get(c.sha);
        const similarity = typeof raw === "number"
          ? Math.min(100, Math.max(0, raw))
          : undefined;
        return {
          idx: i,
          time: Number(c?.timestampHours ?? i),
          similarity,
        };
      }),
    [commits, similarityBySha]
  );

  const infoCards = useMemo(() => {
    return reviewSections
      .map((sec, idx) => {
        const endLine = Number(sec?.endLine || 0);
        if (!endLine) return null;
        return {
          idx,
          endLine,
          startLine: Number(sec?.startLine || 0),
          reason: String(sec?.reason || sec?.modelExplanation || "No reason provided"),
          snippet: String(sec?.snippet || ""),
        };
      })
      .filter(Boolean)
      .sort((a, b) => a.endLine - b.endLine);
  }, [reviewSections]);

  const studentStatus = useMemo(() => {
    if (assistLoading) return null;
    if (!assistInfo || assistInfo.status === "updating") return null;

    const dueDateRaw = dueDates[assignment] || null;
    const daysUntilDue = dueDateRaw
      ? (Date.parse(dueDateRaw) - Date.now()) / 86400000
      : null;

    // find previous assignment from dueDates keys
    const assignmentKeys = Object.keys(dueDates);
    const assignmentIndex = assignmentKeys.indexOf(assignment);
    const prevAssignment = assignmentIndex > 0 ? assignmentKeys[assignmentIndex - 1] : null;
    const prevHistory = prevAssignment ? (studentHistoryData[prevAssignment] || null) : null;
    const currentEntry = studentHistoryData[assignment] || null;

    const cls = classifyStatus({
      totalActiveMinutes: assistInfo.totalActiveMinutes,
      avgSim: assistInfo.averageSimilarity,
      lastCommitTimeSec: assistInfo.lastCommitTimeSec,
      totalCommitCount: assistInfo.totalCommitCount,
      daysUntilDue,
      struggleType: assistInfo.struggleType,
      history: prevHistory,
      currentEntry,
    });
    // Carry-forward asterisk fires whenever the immediately-prior assignment
    // was flagged, regardless of whether this assignment is also currently
    // flagged. Matches RepoChooser semantics.
    return { ...cls, prevWasFlagged: Boolean(prevHistory?.flagged) };
  }, [assistInfo, assistLoading, dueDates, assignment, studentHistoryData]);

  return (
    <div className="max-w-[90rem] px-4 py-10 sm:px-6 lg:px-8 lg:py-14 mx-auto">
      <div className="mb-4">
        <Link
          to={`/?assignment=${encodeURIComponent(assignment)}`}
          className="inline-flex items-center gap-x-2 text-sm font-medium text-blue-600 hover:underline dark:text-blue-500"
        >
          Back
        </Link>
      </div>

      <div className="bg-white border border-gray-200 rounded-xl shadow-2xs overflow-hidden dark:bg-neutral-800 dark:border-neutral-700">
        <div className="px-6 py-4 border-b border-gray-200 dark:border-neutral-700">
          <h1 className="text-xl font-semibold text-gray-800 dark:text-neutral-200">
            TA Dashboard
          </h1>
          <p className="text-sm text-gray-600 dark:text-neutral-400">
            {assignment} · {student}
          </p>

          <div className="mt-3 flex flex-wrap items-center gap-2">
            <span className="text-xs text-gray-600 dark:text-neutral-400">
              Status:
            </span>

            {(() => {
              if (assistLoading) return (
                <span className="inline-flex items-center rounded-full px-2 py-0.5 text-[11px] border border-gray-300 text-gray-500 bg-gray-50">
                  loading…
                </span>
              );
              if (assistError) return (
                <span className="inline-flex items-center rounded-full px-2 py-0.5 text-[11px] border border-rose-400 text-rose-700 bg-rose-50">
                  error
                </span>
              );
              if (!studentStatus) return (
                <span className="inline-flex items-center rounded-full px-2 py-0.5 text-[11px] border border-gray-300 text-gray-500 bg-gray-50">
                  —
                </span>
              );

              const { label, reason, flagged, flagReason, prevWasFlagged } = studentStatus;
              const cls =
                label === "needs_help"
                  ? "border border-red-400 text-red-700 bg-red-50 dark:bg-red-950/30"
                  : label === "at_risk"
                  ? "border border-orange-400 text-orange-700 bg-orange-50 dark:bg-orange-950/30"
                  : "border border-emerald-400 text-emerald-700 bg-emerald-50 dark:bg-emerald-950/30";

              const labelText =
                label === "needs_help" ? "Needs help"
                : label === "at_risk" ? "At risk"
                : "On track";

              const tooltipText = [
                reason,
                flagged && flagReason ? flagReason : null,
              ].filter(Boolean).join("\n");

              return (
                <span
                  className={`inline-flex items-center gap-x-1 rounded-full px-2 py-0.5 text-[11px] ${cls}`}
                  title={tooltipText}
                >
                  {labelText}{prevWasFlagged ? " *" : ""}
                </span>
              );
            })()}

            {assistInfo ? (
              <div className="flex flex-wrap gap-2 ml-2">
                <span className="inline-flex items-center rounded-full px-2 py-0.5 text-[11px] border border-gray-300 text-gray-700 dark:text-neutral-200 dark:border-neutral-600">
                  total active time · {hoursMinutes(assistInfo.totalActiveMinutes || 0)}
                </span>
                <span className="inline-flex items-center rounded-full px-2 py-0.5 text-[11px] border border-gray-300 text-gray-700 dark:text-neutral-200 dark:border-neutral-600">
                  avg sim ·{" "}
                  {typeof assistInfo.averageSimilarity === "number"
                    ? assistInfo.averageSimilarity.toFixed(1) + "%"
                    : "—"}
                </span>
                <span className="inline-flex items-center rounded-full px-2 py-0.5 text-[11px] border border-gray-300 text-gray-700 dark:text-neutral-200 dark:border-neutral-600">
                  max Δ sim burst · {(assistInfo.burstMaxDeltaPP || 0).toFixed(1)}
                </span>
              </div>
            ) : null}
          </div>
        </div>

        {/* Tab bar */}
        <div className="flex border-b border-gray-200 dark:border-neutral-700 px-6">
          <button
            type="button"
            onClick={() => setSearchParams({ tab: "ta" })}
            className={
              "py-3 px-4 text-sm font-medium border-b-2 -mb-px " +
              (activeTab === "ta"
                ? "border-blue-600 text-blue-600 dark:text-blue-400 dark:border-blue-400"
                : "border-transparent text-gray-500 hover:text-gray-700 dark:text-neutral-400 dark:hover:text-neutral-200")
            }
          >
            TA Dashboard
          </button>
          <button
            type="button"
            onClick={() => setSearchParams({ tab: "oh" })}
            className={
              "py-3 px-4 text-sm font-medium border-b-2 -mb-px " +
              (activeTab === "oh"
                ? "border-blue-600 text-blue-600 dark:text-blue-400 dark:border-blue-400"
                : "border-transparent text-gray-500 hover:text-gray-700 dark:text-neutral-400 dark:hover:text-neutral-200")
            }
          >
            OH Dashboard
          </button>
        </div>

        {activeTab === "oh" ? (
          <OHDashboard />
        ) : (
        <div className="p-6">
          {err ? (
            <div className="mb-4 text-sm text-rose-700 bg-rose-50 border border-rose-200 rounded-lg p-3">
              {err}
            </div>
          ) : null}

          <div className="mb-4 flex items-center gap-3">
            <select
              value={file}
              onChange={(e) => setFile(e.target.value)}
              className="w-80 py-2 px-3 rounded-lg border border-gray-200 dark:border-neutral-700"
            >
              {files.map((f) => (
                <option key={f} value={f}>
                  {prettyName(f)}
                </option>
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
                  const sim = similarityBySha.get(c.sha);
                  const review = reviewBySha.get(c.sha);

                  const copyPasteSuperHigh = c?.codeSusIndex === "Super High";
                  const hasPurple =
                    (typeof review?.reviewProbability === "number" && review.reviewProbability > 0) ||
                    asArray(review?.reviewSections).length > 0;

                  return (
                    <li key={c.sha}>
                      <button
                        onClick={() => loadCommitVersion(idx)}
                        title={
                          copyPasteSuperHigh
                            ? asArray(c?.codeSusReasons).join(" | ") || "Code burst"
                            : ""
                        }
                        className={
                          "w-full text-left px-2 py-2 rounded-md mb-1 border " +
                          (isSel
                            ? "bg-blue-100 border-blue-300"
                            : copyPasteSuperHigh
                              ? "bg-rose-50 border-rose-300"
                              : hasPurple
                                ? "bg-purple-50 border-purple-300"
                                : "border-transparent hover:bg-gray-100")
                        }
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-medium">#{idx}</span>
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

                        <div className="mt-1 flex flex-wrap gap-1">
                          {copyPasteSuperHigh && (
                            <span className="inline-flex items-center rounded-full px-2 py-0.5 text-[10px] border border-rose-400 text-rose-700">
                              code burst
                            </span>
                          )}
                          {typeof sim === "number" && (
                            <span className="inline-flex items-center rounded-full px-2 py-0.5 text-[10px] border border-blue-400 text-blue-700">
                              sim · {sim.toFixed(1)}%
                            </span>
                          )}
                          {typeof review?.reviewProbability === "number" && review.reviewProbability > 0 && (
                            <span className="inline-flex items-center rounded-full px-2 py-0.5 text-[10px] border border-purple-400 text-purple-700">
                              review · {review.reviewProbability.toFixed(1)}%
                            </span>
                          )}
                        </div>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>

            {/* Code viewer + info cards */}
            <div className="bg-[#0B1020] rounded-xl p-3 h-[520px] overflow-y-auto overflow-x-hidden">
              <SyntaxHighlighter
                language="cpp"
                style={vscDarkPlus}
                showLineNumbers
                wrapLines
                codeTagProps={{
                  style: { whiteSpace: "pre-wrap", wordBreak: "break-word" },
                }}
                lineProps={(lineNumber) => {
                  const idx0 = lineNumber - 1;

                  const isAdded = addedLineIndices.includes(idx0);
                  const isReviewFlagged = reviewLineSet.has(lineNumber);
                  const isBurst = redLineSet.has(lineNumber);

                  if (isBurst) {
                    return { style: { backgroundColor: "rgba(244, 63, 94, 0.18)" } };
                  }
                  if (isReviewFlagged) {
                    return { style: { backgroundColor: "rgba(168, 85, 247, 0.16)" } };
                  }
                  if (isAdded) {
                    return { style: { backgroundColor: "rgba(7,153,244,0.18)" } };
                  }
                  return {};
                }}
                customStyle={{
                  margin: 0,
                  background: "transparent",
                  fontSize: "13px",
                }}
              >
                {code}
              </SyntaxHighlighter>

              {asArray(selectedCommit?.burstSections).length > 0 && (
                <div className="mt-3 border-t border-white/10 pt-3 text-xs text-slate-200/90">
                  <div className="flex items-center gap-2">
                    <span className="inline-flex items-center justify-center size-5 rounded-full bg-rose-600/30 border border-rose-400/60 text-rose-100">
                      !
                    </span>
                    <span className="text-[11px]">
                      Code burst suspected in ranges:{" "}
                      {asArray(selectedCommit.burstSections)
                        .map((r) => `${r.startLine}–${r.endLine}`)
                        .join(", ")}
                    </span>
                  </div>
                </div>
              )}

              {infoCards.length > 0 && (
                <div className="mt-3 border-t border-white/10 pt-3 space-y-2">
                  {infoCards.map((c) => {
                    const open = hoverSecIdx === c.idx;
                    return (
                      <div
                        key={c.idx}
                        className="text-xs text-slate-200/90"
                        onMouseEnter={() => setHoverSecIdx(c.idx)}
                        onMouseLeave={() => setHoverSecIdx(null)}
                      >
                        <div className="flex items-center gap-2">
                          <span className="inline-flex items-center justify-center size-5 rounded-full bg-purple-600/30 border border-purple-400/60 text-purple-100">
                            i
                          </span>
                          <span className="text-[11px]">
                            Review note for lines {c.startLine}–{c.endLine}
                          </span>
                        </div>

                        {open && (
                          <div className="mt-2 rounded-lg border border-purple-400/40 bg-purple-950/30 p-2">
                            <div className="text-[11px] leading-snug">
                              <span className="opacity-80">Reason: </span>
                              {c.reason}
                            </div>
                            {c.snippet ? (
                              <div className="mt-2 text-[10px] opacity-80 whitespace-pre-wrap">
                                {c.snippet.length > 500 ? c.snippet.slice(0, 500) + "…" : c.snippet}
                              </div>
                            ) : null}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Graphs */}
            <div className="space-y-5">
              <div className="text-xs text-gray-400 dark:text-gray-500 mb-1 text-center tracking-wide uppercase">
                Commit history metrics
              </div>

              {/* Cumulative Lines of Code */}
              <div className="bg-gray-50 dark:bg-neutral-900/40 rounded-xl px-3 pt-3 pb-1">
                <div className="mb-2 text-[11px] font-semibold text-gray-600 dark:text-gray-300">
                  Cumulative Lines of Code
                </div>
                <ResponsiveContainer width="100%" height={130}>
                  <AreaChart data={commitsData} margin={{ top: 4, right: 8, left: -10, bottom: 16 }}>
                    <defs>
                      <linearGradient id="gradLines" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="5%" stopColor="#6366f1" stopOpacity={0.3} />
                        <stop offset="95%" stopColor="#6366f1" stopOpacity={0.02} />
                      </linearGradient>
                    </defs>
                    <CartesianGrid strokeDasharray="3 3" stroke="#e5e7eb" strokeOpacity={0.5} />
                    <XAxis
                      dataKey="time"
                      tick={{ fontSize: 9, fill: "#9ca3af" }}
                      tickFormatter={(v) => `${Math.round(v * 10) / 10}h`}
                      label={{ value: "Hours", position: "insideBottom", offset: -10, fontSize: 9, fill: "#9ca3af" }}
                    />
                    <YAxis
                      tick={{ fontSize: 9, fill: "#9ca3af" }}
                      allowDecimals={false}
                      domain={[0, "auto"]}
                      width={28}
                    />
                    <Tooltip
                      contentStyle={{ fontSize: 11, borderRadius: 8, border: "1px solid #e5e7eb" }}
                      formatter={(v) => [v, "Lines"]}
                      labelFormatter={(v) => `${Math.round(v * 10) / 10}h`}
                    />
                    <Area
                      dataKey="runningLines"
                      stroke="#6366f1"
                      strokeWidth={2}
                      fill="url(#gradLines)"
                      dot={false}
                      activeDot={{ r: 4, fill: "#6366f1" }}
                    />
                  </AreaChart>
                </ResponsiveContainer>
              </div>

              {/* Lines Changed per Commit */}
              <div className="bg-gray-50 dark:bg-neutral-900/40 rounded-xl px-3 pt-3 pb-1">
                <div className="mb-2 text-[11px] font-semibold text-gray-600 dark:text-gray-300">
                  Lines Changed per Commit
                </div>
                <ResponsiveContainer width="100%" height={130}>
                  <BarChart data={diffData} margin={{ top: 4, right: 8, left: -10, bottom: 16 }}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#e5e7eb" strokeOpacity={0.5} />
                    <XAxis
                      dataKey="idx"
                      tick={{ fontSize: 9, fill: "#9ca3af" }}
                      label={{ value: "Commit", position: "insideBottom", offset: -10, fontSize: 9, fill: "#9ca3af" }}
                    />
                    <YAxis
                      tick={{ fontSize: 9, fill: "#9ca3af" }}
                      allowDecimals={false}
                      width={28}
                    />
                    <Tooltip
                      contentStyle={{ fontSize: 11, borderRadius: 8, border: "1px solid #e5e7eb" }}
                    />
                    <Bar dataKey="added" name="Added" fill="#22c55e" radius={[3, 3, 0, 0]} maxBarSize={20} />
                    <Bar dataKey="deleted" name="Deleted" fill="#f87171" radius={[3, 3, 0, 0]} maxBarSize={20} />
                  </BarChart>
                </ResponsiveContainer>
                <div className="flex items-center justify-center gap-4 mb-1">
                  <span className="flex items-center gap-1 text-[10px] text-gray-400">
                    <span className="inline-block w-2 h-2 rounded-sm bg-[#22c55e]" />
                    Added
                  </span>
                  <span className="flex items-center gap-1 text-[10px] text-gray-400">
                    <span className="inline-block w-2 h-2 rounded-sm bg-[#f87171]" />
                    Deleted
                  </span>
                </div>
              </div>

              {/* Similarity to Reference Solution */}
              <div className="bg-gray-50 dark:bg-neutral-900/40 rounded-xl px-3 pt-3 pb-1">
                <div className="mb-2 text-[11px] font-semibold text-gray-600 dark:text-gray-300">
                  Similarity to Reference Solution
                </div>
                <ResponsiveContainer width="100%" height={130}>
                  <AreaChart data={similarityChartData} margin={{ top: 4, right: 8, left: -10, bottom: 16 }}>
                    <defs>
                      <linearGradient id="gradSim" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="5%" stopColor="#a78bfa" stopOpacity={0.35} />
                        <stop offset="95%" stopColor="#a78bfa" stopOpacity={0.02} />
                      </linearGradient>
                    </defs>
                    <CartesianGrid strokeDasharray="3 3" stroke="#e5e7eb" strokeOpacity={0.5} />
                    <XAxis
                      dataKey="time"
                      tick={{ fontSize: 9, fill: "#9ca3af" }}
                      tickFormatter={(v) => `${Math.round(v * 10) / 10}h`}
                      label={{ value: "Hours", position: "insideBottom", offset: -10, fontSize: 9, fill: "#9ca3af" }}
                    />
                    <YAxis
                      domain={[0, 100]}
                      ticks={[0, 25, 50, 75, 100]}
                      tick={{ fontSize: 9, fill: "#9ca3af" }}
                      tickFormatter={(v) => `${Math.round(v)}%`}
                      width={32}
                      allowDataOverflow={true}
                      type="number"
                    />
                    <Tooltip
                      contentStyle={{ fontSize: 11, borderRadius: 8, border: "1px solid #e5e7eb" }}
                      formatter={(v) => v != null ? [`${Math.round(v * 10) / 10}%`, "Similarity"] : ["—", "Similarity"]}
                      labelFormatter={(v) => `${Math.round(v * 10) / 10}h`}
                    />
                    <Area
                      dataKey="similarity"
                      stroke="#a78bfa"
                      strokeWidth={2}
                      fill="url(#gradSim)"
                      dot={false}
                      activeDot={{ r: 4, fill: "#a78bfa" }}
                      connectNulls={false}
                      isAnimationActive={false}
                    />
                  </AreaChart>
                </ResponsiveContainer>
              </div>
            </div>
          </div>

          {rawFiles ? null : null}
        </div>
        )}
      </div>
    </div>
  );
}
