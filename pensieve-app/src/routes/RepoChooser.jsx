// src/routes/RepoChooser.jsx
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import {
  listAssignments,
  listStudents,
  getSimilaritySummary,
  getReviewSummary,
  getProgress,
  getUpdates,
  getDueDates,
  getStudentHistory,
} from "../domain/services/bridgeApi";
import { classifyStatus } from "../utils/classifyStatus";

const asArray = (v) => (Array.isArray(v) ? v : []);

function pct(x) {
  if (typeof x !== "number" || !Number.isFinite(x)) return "—";
  return `${x.toFixed(1)}%`;
}
function LoadingBar({ pct }) {
  const isDeterminate = typeof pct === "number" && Number.isFinite(pct);
  const clamped = isDeterminate ? Math.max(0, Math.min(1, pct)) : 0;
  return (
    <span className="inline-flex items-center gap-1.5 align-middle">
      <span className="relative inline-block w-12 h-1.5 overflow-hidden rounded-full bg-gray-200 dark:bg-neutral-700/60">
        {isDeterminate ? (
          <span
            className="absolute inset-y-0 left-0 rounded-full bg-gray-500 dark:bg-neutral-300 transition-[width] duration-300 ease-out"
            style={{ width: `${clamped * 100}%` }}
          />
        ) : (
          <>
            <span
              className="absolute inset-y-0 w-1/3 rounded-full bg-gray-500 dark:bg-neutral-300"
              style={{ animation: "rc-loadbar 1.2s ease-in-out infinite" }}
            />
            <style>{`@keyframes rc-loadbar { 0% { left: -33%; } 100% { left: 100%; } }`}</style>
          </>
        )}
      </span>
      <span className="text-[10px] tabular-nums text-gray-500 dark:text-neutral-400">
        {isDeterminate ? `${Math.round(clamped * 100)}%` : "…"}
      </span>
    </span>
  );
}

function minutes(x) {
  if (typeof x !== "number" || !Number.isFinite(x)) return "—";
  return `${Math.round(x)}m`;
}
function hoursMinutes(totalMinutes) {
  if (typeof totalMinutes !== "number" || !Number.isFinite(totalMinutes)) return "—";

  const h = Math.floor(totalMinutes / 60);
  const m = Math.round(totalMinutes % 60);

  if (h > 0 && m > 0) return `${h}h ${m}m`;
  if (h > 0) return `${h}h`;
  return `${m}m`;
}


function badgeClass(kind) {
  if (kind === "updating")
    return "border border-gray-300 text-gray-600 bg-gray-50 dark:bg-neutral-900/30 dark:border-neutral-700 dark:text-neutral-300";
  if (kind === "error" || kind === "no_repo")
    return "border border-rose-400 text-rose-700 bg-rose-50 dark:bg-rose-950/30";
  if (kind === "needs_help")
    return "border border-red-400 text-red-700 bg-red-50 dark:bg-red-950/30";
  if (kind === "at_risk")
    return "border border-orange-400 text-orange-700 bg-orange-50 dark:bg-orange-950/30";
  if (kind === "on_track")
    return "border border-emerald-400 text-emerald-700 bg-emerald-50 dark:bg-emerald-950/30";
  if (kind === "flag")
    return "border border-purple-400 text-purple-700 bg-purple-50 dark:bg-purple-950/30";
  if (kind === "ok")
    return "border border-emerald-400 text-emerald-700 bg-emerald-50 dark:bg-emerald-950/30";
  return "border border-gray-300 text-gray-700";
}

function cmpBasic(a, b) {
  if (a == null && b == null) return 0;
  if (a == null) return 1;
  if (b == null) return -1;
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function statusRank(label) {
  if (!label) return 0;
  if (label === "needs_help") return 1;
  if (label === "at_risk") return 2;
  if (label === "on_track") return 3;
  return 4;
}

function sortKeyLabel(k) {
  if (k === "assistance") return "Status";
  if (k === "burst") return "Δ Sim Burst";
  if (k == "")
  return "";
}

function sortDirLabel(d) {
  if (d === "asc") return "Ascending";
  if (d === "desc") return "Descending";
  return "";
}

export default function RepoChooser() {
  const [searchParams] = useSearchParams();
  const [assignments, setAssignments] = useState([]);
  const [assignment, setAssignment] = useState(searchParams.get("assignment") || "");

  const [students, setStudents] = useState([]);
  const [simByStudent, setSimByStudent] = useState(() => new Map());
  const [reviewByStudent, setReviewByStudent] = useState(() => new Map());
  const [historyByStudent, setHistoryByStudent] = useState(() => new Map());

  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState("");

  const [dueDates, setDueDates] = useState({});
  const [progress, setProgressState] = useState(null);
  const [since, setSince] = useState("");


  const [sortKey, setSortKey] = useState("none");
  const [sortDir, setSortDir] = useState("asc");
  const [openSortMenu, setOpenSortMenu] = useState(null); 
  const sortMenuRef = useRef(null);

  function applySort(k, dir) {
    setSortKey(k);
    setSortDir(dir);
    setOpenSortMenu(null);
  }

  function clearSort() {
    setSortKey("none");
    setSortDir("asc");
    setOpenSortMenu(null);
  }

  function toggleMenu(k) {
    setOpenSortMenu((cur) => (cur === k ? null : k));
  }

  useEffect(() => {
    function onDocMouseDown(e) {
      if (!openSortMenu) return;
      const el = sortMenuRef.current;
      if (!el) return;
      if (el.contains(e.target)) return;
      setOpenSortMenu(null);
    }
    document.addEventListener("mousedown", onDocMouseDown);
    return () => document.removeEventListener("mousedown", onDocMouseDown);
  }, [openSortMenu]);

  const pollingRef = useRef(false);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const res = await listAssignments();
        const arr = asArray(res?.assignments);
        if (!alive) return;
        setAssignments(arr);
        setAssignment((cur) => cur || arr[0] || "");
      } catch (e) {
        if (!alive) return;
        setErr(e?.message || String(e));
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    getDueDates()
      .then((res) => setDueDates(res?.dueDates || {}))
      .catch(() => setDueDates({}));
  }, []);

  useEffect(() => {
    if (!assignment) return;
    let alive = true;

    (async () => {
      setLoading(true);
      setErr("");
      setStudents([]);
      setSimByStudent(new Map());
      setReviewByStudent(new Map());
      setHistoryByStudent(new Map());
      setProgressState(null);
      setSince("");

      try {
        const sRes = await listStudents(assignment);
        const st = asArray(sRes?.students);
        if (!alive) return;
        setStudents(st);

        const [simRes, reviewRes] = await Promise.all([
          getSimilaritySummary(assignment),
          getReviewSummary(assignment),
        ]);

        if (!alive) return;

        const simMap = new Map();
        for (const row of asArray(simRes?.items)) {
          if (row?.student) simMap.set(String(row.student), row);
        }

        const reviewMap = new Map();
        for (const row of asArray(reviewRes?.items)) {
          if (row?.student) reviewMap.set(String(row.student), row);
        }

        setSimByStudent(simMap);
        setReviewByStudent(reviewMap);

        const histMap = new Map();
        await Promise.all(
          st.map(async (s) => {
            try {
              const res = await getStudentHistory(String(s));
              if (res?.history) histMap.set(String(s), res.history);
            } catch {}
          })
        );
        if (alive) setHistoryByStudent(histMap);

        setSince(new Date().toISOString());
      } catch (e) {
        if (!alive) return;
        setErr(e?.message || String(e));
      } finally {
        if (alive) setLoading(false);
      }
    })();

    return () => {
      alive = false;
    };
  }, [assignment]);

  useEffect(() => {
    if (!assignment) return;

    let alive = true;

    const interval = setInterval(async () => {
      if (!alive) return;
      if (pollingRef.current) return;
      pollingRef.current = true;

      try {
        const [p, u] = await Promise.all([
          getProgress(assignment).catch(() => null),
          getUpdates(assignment, since).catch(() => null),
        ]);

        if (!alive) return;

        if (p) setProgressState(p);

        if (u) {
          const simUpdates = asArray(u.similarity);
          const reviewUpdates = asArray(u.review);

          if (simUpdates.length) {
            setSimByStudent((prev) => {
              const next = new Map(prev);
              for (const row of simUpdates) {
                if (row?.student) next.set(String(row.student), row);
              }
              return next;
            });
          }

          if (reviewUpdates.length) {
            setReviewByStudent((prev) => {
              const next = new Map(prev);
              for (const row of reviewUpdates) {
                if (row?.student) next.set(String(row.student), row);
              }
              return next;
            });
          }

          if (u.serverTime) setSince(String(u.serverTime));
        }
      } finally {
        pollingRef.current = false;
      }
    }, 2000);

    return () => {
      alive = false;
      clearInterval(interval);
    };
  }, [assignment, since]);

  const rowsRaw = useMemo(() => {
    const out = [];
    for (const s of students) {
      const sim = simByStudent.get(String(s)) || null;
      const review = reviewByStudent.get(String(s)) || null;

      const simStatus = String(sim?.status || "updating");
      const reviewStatus = String(review?.status || "updating");

      const avgSim =
        typeof sim?.averageSimilarity === "number" ? sim.averageSimilarity : null;

      const reviewProb =
        typeof review?.reviewProbability === "number" ? review.reviewProbability : null;

      const struggleType = String(sim?.struggleType || "");
      const reviewFlag = Boolean(review?.reviewFlag);
      const burstFlag = Boolean(review?.burstFlag);

      const totalActiveMinutes =
        typeof sim?.totalActiveMinutes === "number" ? sim.totalActiveMinutes : null;
      const lastCommitTimeSec =
        typeof sim?.lastCommitTimeSec === "number" ? sim.lastCommitTimeSec : null;
      const totalCommitCount =
        typeof sim?.totalCommitCount === "number" ? sim.totalCommitCount : null;
      const burstMaxDeltaPP =
        typeof sim?.burstMaxDeltaPP === "number" ? sim.burstMaxDeltaPP : null;

      // compute daysUntilDue for current assignment
      const dueDateRaw = dueDates[assignment] || null;
      const daysUntilDue = dueDateRaw
        ? (Date.parse(dueDateRaw) - Date.now()) / 86400000
        : null;

      // find previous assignment from dueDates keys
      const assignmentKeys = Object.keys(dueDates);
      const assignmentIndex = assignmentKeys.indexOf(assignment);
      const prevAssignment = assignmentIndex > 0 ? assignmentKeys[assignmentIndex - 1] : null;

      // get N-1 history for this student
      const studentHistory = historyByStudent.get(String(s)) || {};
      const prevHistory = prevAssignment ? (studentHistory[prevAssignment] || null) : null;
      const currentEntry = studentHistory[assignment] || null;

      // run frontend classifier
      const status = simStatus === "updating"
        ? { label: null, reason: null, flagged: false, flagReason: null, repeatFlagged: false }
        : classifyStatus({
            totalActiveMinutes,
            avgSim,
            lastCommitTimeSec,
            totalCommitCount,
            daysUntilDue,
            struggleType,
            history: prevHistory,
            currentEntry,
          });
      const prevWasFlagged = Boolean(status.repeatFlagged);

      out.push({
        student: String(s),
        simStatus,
        reviewStatus,
        avgSim,
        reviewProb,
        struggleType,
        totalActiveMinutes,
        burstMaxDeltaPP,
        reviewFlag,
        burstFlag,
        statusLabel: status.label,
        statusReason: status.reason,
        statusFlagged: status.flagged,
        statusFlagReason: status.flagReason,
        prevWasFlagged,
        assistanceRank: statusRank(status.label),
      });
    }
    return out;
  }, [students, simByStudent, reviewByStudent, assignment, dueDates, historyByStudent]);

  const rows = useMemo(() => {
  const arr = [...rowsRaw];

  function dir(c) {
    return sortDir === "asc" ? c : -c;
  }

  if (sortKey === "student") {
    arr.sort((a, b) =>
      dir(a.student.localeCompare(b.student, undefined, { sensitivity: "base" }))
    );
    return arr;
  }

  if (sortKey === "assistance") {
    arr.sort((a, b) => {
      const c = cmpBasic(a.assistanceRank, b.assistanceRank);
      if (c !== 0) return dir(c);
      return dir(a.student.localeCompare(b.student, undefined, { sensitivity: "base" }));
    });
    return arr;
  }

  if (sortKey === "avgSim") {
    arr.sort((a, b) => {
      const c = cmpBasic(a.avgSim, b.avgSim);
      if (c !== 0) return dir(c);
      return dir(a.student.localeCompare(b.student, undefined, { sensitivity: "base" }));
    });
    return arr;
  }

  if (sortKey === "reviewProb") {
    arr.sort((a, b) => {
      const c = cmpBasic(a.reviewProb, b.reviewProb);
      if (c !== 0) return dir(c);
      return dir(a.student.localeCompare(b.student, undefined, { sensitivity: "base" }));
    });
    return arr;
  }

  if (sortKey === "active") {
    arr.sort((a, b) => {
      const c = cmpBasic(a.totalActiveMinutes, b.totalActiveMinutes);
      if (c !== 0) return dir(c);
      return dir(a.student.localeCompare(b.student, undefined, { sensitivity: "base" }));
    });
    return arr;
  }

  if (sortKey === "burst") {
    arr.sort((a, b) => {
      const aVal = a.simStatus === "updating" ? null : a.burstMaxDeltaPP;
      const bVal = b.simStatus === "updating" ? null : b.burstMaxDeltaPP;
      const c = cmpBasic(aVal, bVal);
      if (c !== 0) return dir(c);
      return dir(a.student.localeCompare(b.student, undefined, { sensitivity: "base" }));
    });
    return arr;
  }

  return arr;
}, [rowsRaw, sortKey, sortDir]);


  const progressLabel = useMemo(() => {
    if (!progress) return "—";
    const total = Number(progress.total || 0);
    const done = Number(progress.done || 0);
    if (!total) return `${done} done`;
    return `${done}/${total}`;
  }, [progress]);

  // Fraction used to drive the per-row LoadingBar. Falls back to indeterminate
  // when total is unknown.
  const progressPct = useMemo(() => {
    const total = Number(progress?.total || 0);
    const done = Number(progress?.done || 0);
    if (total <= 0) return null;
    return done / total;
  }, [progress]);

  const sortChip =
    sortKey !== "none" ? `${sortKeyLabel(sortKey)} · ${sortDirLabel(sortDir)}` : "";

  function SortHeader({ k, label }) {
    const active = sortKey === k;
    const isOpen = openSortMenu === k;

    return (
      <div className="relative inline-block" ref={isOpen ? sortMenuRef : null}>
        <button
          type="button"
          onClick={() => toggleMenu(k)}
          className={
            "inline-flex items-center gap-2 rounded-md px-2 py-1 hover:bg-gray-100 dark:hover:bg-neutral-800/60 " +
            (active ? "font-semibold" : "font-medium")
          }
          title="Sort options"
        >
          <span className="whitespace-nowrap">{label}</span>
          <span className="text-[10px] opacity-70">
            {active ? (sortDir === "asc" ? "▲" : "▼") : "↕"}
          </span>
        </button>

        {isOpen ? (
  <div className="absolute z-50 mt-2 w-44 rounded-lg border border-gray-200 bg-white shadow-lg dark:bg-neutral-900 dark:border-neutral-700 flex flex-col">
    <button
      type="button"
      onClick={() => applySort(k, "asc")}
      className={
        "block w-full text-left px-3 py-2 text-xs hover:bg-gray-50 dark:hover:bg-neutral-800 " +
        (active && sortDir === "asc" ? "font-semibold" : "")
      }
    >
      Ascending
    </button>

    <button
      type="button"
      onClick={() => applySort(k, "desc")}
      className={
        "block w-full text-left px-3 py-2 text-xs hover:bg-gray-50 dark:hover:bg-neutral-800 " +
        (active && sortDir === "desc" ? "font-semibold" : "")
      }
    >
      Descending
    </button>

    <div className="h-px bg-gray-100 dark:bg-neutral-700" />

    <button
      type="button"
      onClick={clearSort}
      className="block w-full text-left px-3 py-2 text-xs text-gray-600 hover:bg-gray-50 dark:text-neutral-300 dark:hover:bg-neutral-800"
    >
      Clear sort
    </button>
  </div>
) : null}

      </div>
    );
  }

  return (
    <div className="max-w-[90rem] px-4 py-10 sm:px-6 lg:px-8 lg:py-14 mx-auto">
      <div className="mb-6 flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-xl font-semibold text-gray-800 dark:text-neutral-200">
            Class Dashboard
          </h1>
          

          <div className="mt-3 flex flex-wrap items-center gap-2">
            <span className="text-xs text-gray-600 dark:text-neutral-400">
              Progress:
            </span>
            <span
              className={
                "inline-flex items-center rounded-full px-2 py-0.5 text-[11px] " +
                badgeClass(progress?.phase === "idle" ? "updating" : "ok")
              }
              title={progress?.phase || "unknown"}
            >
              {progressLabel} · queue {Number(progress?.queueDepth || 0)}
            </span>

            {progress?.phase ? (
              <span className="text-[11px] text-gray-500 dark:text-neutral-500">
                phase: {progress.phase}
              </span>
            ) : null}

            {sortChip ? (
              <span
                className="ml-2 inline-flex items-center rounded-full px-2 py-0.5 text-[11px] border border-blue-300 text-blue-700 bg-blue-50 dark:bg-blue-950/30 dark:border-blue-800/50 dark:text-blue-200"
                title="Current sort"
              >
                Sorted: {sortChip}
              </span>
            ) : null}
          </div>
        </div>

        <div className="flex flex-wrap items-end gap-3">
          <div>
            <label className="block text-xs text-gray-600 dark:text-neutral-400">
              Assignment
            </label>
            <select
              value={assignment}
              onChange={(e) => setAssignment(e.target.value)}
              className="mt-1 w-44 py-2 px-3 rounded-lg border border-gray-200 dark:border-neutral-700 dark:bg-neutral-900"
            >
              {assignments.map((a) => (
                <option key={a} value={a}>
                  {a}
                </option>
              ))}
            </select>
          </div>

          {loading ? (
            <div className="text-xs text-gray-500 dark:text-neutral-400">
              loading…
            </div>
          ) : null}
        </div>
      </div>

      {err ? (
        <div className="mb-4 text-sm text-rose-700 bg-rose-50 border border-rose-200 rounded-lg p-3">
          {err}
        </div>
      ) : null}

     <div className="relative bg-white border border-gray-200 rounded-xl shadow-2xs dark:bg-neutral-800 dark:border-neutral-700">
  <div className="max-h-[70vh] overflow-y-auto">
    <table className="min-w-full text-sm">
      <thead className="sticky top-0 z-30 bg-gray-50 dark:bg-neutral-900/30 text-gray-700 dark:text-neutral-200">
              <tr>
                <th className="text-left px-4 py-3 whitespace-nowrap">Student</th>

                <th className="text-left px-4 py-3 whitespace-nowrap">
                  <SortHeader k="assistance" label="Status" />
                </th>

                 <th className="text-left px-4 py-3 whitespace-nowrap">
                  <SortHeader k="avgSim" label="Average Similarity" />
                </th>

                {/* Review column — hidden for now, re-enable if needed
                <th className="text-left px-4 py-3 whitespace-nowrap">Review</th>
                */}

                  <th className="text-left px-4 py-3 whitespace-nowrap">
                  <SortHeader k="active" label="Total Active Time" />
                </th>

                <th className="text-left px-4 py-3 whitespace-nowrap">
                  <SortHeader k="burst" label="Δ Sim Burst" />
                </th>

                <th className="text-left px-4 py-3 whitespace-nowrap">View</th>
              </tr>
            </thead>

            <tbody className="divide-y divide-gray-100 dark:divide-neutral-700">
              {rows.map((r) => {
                const statusKind =
                  r.simStatus === "updating" || !r.statusLabel
                    ? "updating"
                    : r.simStatus === "no_repo"
                    ? "error"
                    : r.statusLabel;

                const isUpdating = r.simStatus === "updating" || !r.statusLabel;
                const labelText =
                  isUpdating
                    ? null
                    : r.simStatus === "no_repo"
                    ? "No repo"
                    : r.statusLabel === "needs_help" ? "Needs help"
                    : r.statusLabel === "at_risk" ? "At risk"
                    : r.statusLabel === "on_track" ? "On track"
                    : "Error";
                const carriedFlag = Boolean(r.prevWasFlagged);

                const tooltipText = [
                  r.statusReason,
                  r.statusFlagged && r.statusFlagReason ? r.statusFlagReason : null,
                ].filter(Boolean).join("\n");
                const simKind = r.simStatus === "updating" || !r.statusLabel
                  ? "updating"
                  : carriedFlag
                  ? "flag"
                  : r.statusLabel;

                const reviewKind =
                  r.reviewStatus === "updating"
                    ? "updating"
                    : r.reviewFlag || r.burstFlag
                    ? "flag"
                    : "ok";

                return (
                  <tr key={r.student} className="text-gray-800 dark:text-neutral-200">
                    <td className="px-4 py-3 whitespace-nowrap font-medium">
                      {r.student}
                    </td>

                    <td className="px-4 py-3 whitespace-nowrap">
                      <span
                        className={
                          "inline-flex items-center gap-x-1 rounded-full px-2 py-0.5 text-[11px] " +
                          badgeClass(statusKind)
                        }
                        title={tooltipText}
                      >
                        {isUpdating ? <LoadingBar pct={progressPct} /> : (
                          <>
                            {labelText}
                            {carriedFlag ? " *" : ""}
                          </>
                        )}
                      </span>
                    </td>

                    <td className="px-4 py-3 whitespace-nowrap">
                      <span
                        className={
                          "inline-flex items-center rounded-full px-2 py-0.5 text-[11px] " +
                          badgeClass(simKind)
                        }
                      >
                        {r.simStatus === "updating" ? <LoadingBar pct={progressPct} /> : pct(r.avgSim)}
                      </span>
                    </td>

                    {/* Review cell — hidden for now, re-enable if needed
                    <td className="px-4 py-3 whitespace-nowrap">
                      <span
                        className={
                          "inline-flex items-center rounded-full px-2 py-0.5 text-[11px] " +
                          badgeClass(reviewKind)
                        }
                        title={
                          r.reviewStatus === "updating"
                            ? "updating"
                            : r.reviewFlag
                            ? "reviewFlag true"
                            : r.burstFlag
                            ? "burstFlag true"
                            : "ok"
                        }
                      >
                        {r.reviewStatus === "updating" ? "updating" : pct(r.reviewProb)}
                      </span>
                    </td>
                    */}

                    <td className="px-4 py-3 whitespace-nowrap">
                      {r.simStatus === "updating" ? <LoadingBar pct={progressPct} /> : hoursMinutes(r.totalActiveMinutes)}
                    </td>

                    <td className="px-4 py-3 whitespace-nowrap">
                      {r.simStatus === "updating"
                        ? <LoadingBar pct={progressPct} />
                        : typeof r.burstMaxDeltaPP === "number"
                        ? r.burstMaxDeltaPP.toFixed(1)
                        : "—"}
                    </td>

                    <td className="px-4 py-3 whitespace-nowrap">
                      <Link
                        to={`/${encodeURIComponent(assignment)}/${encodeURIComponent(
                          r.student
                        )}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-blue-600 hover:underline dark:text-blue-500"
                      >
                        View
                      </Link>
                    </td>
                  </tr>
                );
              })}

              {!rows.length ? (
                <tr>
                  <td
                    className="px-4 py-6 text-sm text-gray-500 dark:text-neutral-400"
                    colSpan={7}
                  >
                    No students found for this assignment.
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>

          <div className="px-4 py-3 text-xs text-gray-500 dark:text-neutral-400 border-t border-gray-100 dark:border-neutral-700">
        </div>
      </div>
    </div>
  );
}
