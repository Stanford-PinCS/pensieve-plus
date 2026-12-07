import { useState, useMemo, useCallback, useRef, useEffect } from "react";
function parseMethodBlocks(text) {
  if (!text) return [];
  const blocks = [];
  const lines = text.split("\n");
  const header = /^###\s+(.+?):\s*(.+?)\s*$/;
  const field = /^\s*-\s*\*\*(.+?):\*\*\s*(.*)$/;
  let current = null;

  for (const line of lines) {
    const h = line.match(header);
    if (h) {
      if (current) blocks.push(current);
      current = { file: h[1].trim(), method: h[2].trim(), fields: {} };
    } else if (current) {
      const f = line.match(field);
      if (f) current.fields[f[1].trim().toLowerCase()] = f[2].trim();
    }
  }
  if (current) blocks.push(current);
  return blocks;
}

function isEmptyField(v) {
  if (!v) return true;
  const t = v.replace(/[.\s]+$/, "").trim().toLowerCase();
  return (
    !t ||
    t === "none" ||
    t === "n/a" ||
    t === "-" ||
    t.startsWith("no approach") ||
    t.startsWith("no change")
  );
}
function buildTimelines(commitObjs) {
  const methodKeys = [];
  const seen = new Set();
  const blocksByMethod = new Map();

  commitObjs.forEach((c, ci) => {
    for (const b of c.methods) {
      const f = b.fields || {};
      const allEmpty =
        isEmptyField(f["approach removed"]) &&
        isEmptyField(f["replaced with"]) &&
        isEmptyField(f["logic changes"]) &&
        isEmptyField(f["minor changes"]);
      if (allEmpty) continue;
      const key = `${b.file}::${b.method}`;
      if (!seen.has(key)) {
        seen.add(key);
        methodKeys.push({ key, file: b.file, method: b.method });
        blocksByMethod.set(key, new Map());
      }
      blocksByMethod.get(key).set(ci, b);
    }
  });

  const totalCommits = commitObjs.length;

  const commitHasReal = commitObjs.map((c) =>
    c.methods.some((b) => {
      const f = b.fields || {};
      return (
        !isEmptyField(f["approach removed"]) ||
        !isEmptyField(f["replaced with"]) ||
        !isEmptyField(f["logic changes"]) ||
        !isEmptyField(f["minor changes"])
      );
    }),
  );

  const timelines = methodKeys.map((mk) => {
    const blocks = blocksByMethod.get(mk.key);
    const touchedIndices = [...blocks.keys()].sort((a, b) => a - b);
    const touchedSet = new Set(touchedIndices);

    const lookAhead = (j) => {
      for (let k = j; k < totalCommits; k++) {
        if (touchedSet.has(k)) return "touch";
        if (commitHasReal[k]) return "elsewhere";
      }
      return "none";
    };

    const attempts = [];
    let cur = null;
    const openAttempt = (idx) => ({
      commits: [idx],
      start: idx,
      end: idx,
      state: "merged",
      block: null,
      blocks: [],
      mergePoint: null,
      spanEnd: idx,
      noiseCommits: [],
    });

    const isScrapBlock = (b) => {
      const f = b?.fields || {};
      return !isEmptyField(f["approach removed"]) && isEmptyField(f["replaced with"]);
    };

    for (let i = 0; i < totalCommits; i++) {
      const touched = touchedSet.has(i);
      const realElsewhere = commitHasReal[i] && !touched;
      if (touched) {
        if (!cur) cur = openAttempt(i);
        else {
          cur.commits.push(i);
          cur.end = i;
          cur.spanEnd = i;
        }
        // If this commit scraps the method, close the attempt here so it
        // gets marked scrapped. A subsequent touched commit starts a fresh attempt.
        if (cur && i > cur.start && isScrapBlock(blocks.get(i))) {
          attempts.push(cur);
          cur = null;
        }
      } else if (realElsewhere) {
        if (cur) {
          cur.mergePoint = i;
          cur.spanEnd = i - 1;
          attempts.push(cur);
          cur = null;
        }
      } else if (cur) {
        const ahead = lookAhead(i + 1);
        if (ahead === "elsewhere") {
          cur.mergePoint = i;
          cur.spanEnd = i - 1;
          attempts.push(cur);
          cur = null;
        } else {
          cur.spanEnd = i;
          cur.noiseCommits.push(i);
        }
      }
    }
    if (cur) attempts.push(cur);

    attempts.forEach((att) => {
      const lastBlock = blocks.get(att.end);
      att.block = lastBlock;
      att.blocks = att.commits.map((ci) => blocks.get(ci));

      const removed = (lastBlock.fields["approach removed"] || "").toLowerCase();
      const replaced = (lastBlock.fields["replaced with"] || "").toLowerCase();
      if (!isEmptyField(removed) && isEmptyField(replaced)) {
        att.state = "scrapped";
        att.mergePoint = null;
        att.spanEnd = att.end;
        att.noiseCommits = att.noiseCommits.filter((ci) => ci < att.end);
        return;
      }

      att.state = att.mergePoint != null ? "merged" : "inProgress";
    });

    const spanCommits = new Set();
    attempts.forEach((att) => {
      for (let j = att.start; j <= att.spanEnd; j++) spanCommits.add(j);
    });

    const untouched = [];
    for (let i = 0; i < totalCommits; i++) {
      if (!touchedSet.has(i) && !spanCommits.has(i)) untouched.push(i);
    }

    const lineColorAt = new Array(totalCommits).fill("gray");
    const events = [];
    for (const att of attempts) {
      if (att.state === "merged" && att.mergePoint != null) {
        events.push({ at: att.mergePoint, to: "current" });
      } else if (att.state === "scrapped") {
        events.push({ at: att.start, to: "gray" });
      }
    }
    events.sort((a, b) => a.at - b.at);
    let running = "gray";
    let ei = 0;
    for (let i = 0; i < totalCommits; i++) {
      while (ei < events.length && events[ei].at <= i) {
        running = events[ei].to;
        ei++;
      }
      lineColorAt[i] = running;
    }

    return { ...mk, attempts, untouched, lineColorAt };
  });

  return timelines;
}
const LAYOUT = {
  LEFT_LABEL_WIDTH: 200,
  COMMIT_WIDTH: 60,
  ROW_HEIGHT: 80,
  FILE_HEADER_HEIGHT: 22,
  FILE_GAP: 10,
  TOP_PADDING: 40,
  BOTTOM_PADDING: 20,
  RIGHT_PADDING: 40,
  BRANCH_HEIGHT: 26,
};

function computeLayout(commitObjs, timelines) {
  const byFile = new Map();
  for (const t of timelines) {
    if (!byFile.has(t.file)) byFile.set(t.file, []);
    byFile.get(t.file).push(t);
  }

  const mainY = {};
  const fileHeaders = [];
  let y = LAYOUT.TOP_PADDING;
  for (const [file, methods] of byFile) {
    fileHeaders.push({ file, y: y + 12 });
    y += LAYOUT.FILE_HEADER_HEIGHT;
    for (const t of methods) {
      mainY[t.key] = y + LAYOUT.ROW_HEIGHT / 2;
      y += LAYOUT.ROW_HEIGHT;
    }
    y += LAYOUT.FILE_GAP;
  }
  const totalHeight = y + LAYOUT.BOTTOM_PADDING;
  const totalWidth =
    LAYOUT.LEFT_LABEL_WIDTH +
    Math.max(1, commitObjs.length) * LAYOUT.COMMIT_WIDTH +
    LAYOUT.RIGHT_PADDING;
  const commitX = (i) =>
    LAYOUT.LEFT_LABEL_WIDTH + i * LAYOUT.COMMIT_WIDTH + LAYOUT.COMMIT_WIDTH / 2;

  return { mainY, fileHeaders, totalHeight, totalWidth, commitX };
}
const STATE_META = {
  merged: {
    stroke: "#22c55e",
    fill: "#22c55e",
    fillVar: "--merged-fill",
    label: "Current",
    dashed: false,
    direction: -1,
    close: true,
    marker: null,
  },
  scrapped: {
    stroke: "#f87171",
    fill: "#f87171",
    fillVar: "--scrapped-fill",
    label: "Scrapped",
    dashed: true,
    direction: 1,
    close: false,
    marker: "x",
  },
  inProgress: {
    stroke: "#a78bfa",
    fill: "#a78bfa",
    fillVar: "--progress-fill",
    label: "In progress",
    dashed: false,
    direction: -1,
    close: false,
    marker: null,
  },
};
export default function CommitGraph({ commits, summaries, loading }) {
  const commitObjs = useMemo(
    () =>
      (commits || []).map((c, i) => ({
        label: `#${i}`,
        sha: c.sha,
        methods: parseMethodBlocks(summaries?.[c.sha] || ""),
      })),
    [commits, summaries],
  );

  const timelines = useMemo(() => buildTimelines(commitObjs), [commitObjs]);
  const layout = useMemo(
    () => computeLayout(commitObjs, timelines),
    [commitObjs, timelines],
  );
  const hasData = commitObjs.length > 0 && timelines.length > 0;

  const [hover, setHover] = useState(null);
  const [hoverPos, setHoverPos] = useState({ x: 0, y: 0 });

  const handleMove = useCallback((payload, e) => {
    setHover(payload);
    setHoverPos({ x: e.clientX, y: e.clientY });
  }, []);
  const handleLeave = useCallback(() => setHover(null), []);

  return (
    <div className="cg-root" style={styles.root}>
      <style>{globalCss}</style>
      <div style={styles.header}>
        <span style={styles.title}>Method progression</span>
      </div>
      <Legend />
      <div style={styles.scroll}>
        {hasData ? (
          <Graph
            commitObjs={commitObjs}
            timelines={timelines}
            layout={layout}
            onMove={handleMove}
            onLeave={handleLeave}
          />
        ) : (
          <div style={styles.empty}>
            {commitObjs.length === 0
              ? "No commits."
              : "Summaries still generating — the graph will appear as each commit is summarized."}
          </div>
        )}
      </div>
      {hover && <Tooltip payload={hover} pos={hoverPos} />}
    </div>
  );
}
function Legend() {
  const items = [
    { label: "Current", state: "merged" },
    { label: "Scrapped", state: "scrapped" },
    { label: "In progress", state: "inProgress" },
  ];
  return (
    <div style={styles.legend}>
      {items.map((it) => {
        const m = STATE_META[it.state];
        return (
          <span key={it.state} style={styles.legendItem}>
            <span
              style={{
                ...styles.legendDot,
                background: m.fill,
                borderColor: m.stroke,
              }}
            />
            {it.label}
          </span>
        );
      })}
      <span style={styles.legendItem}>
        <span
          style={{
            ...styles.legendDot,
            background: "#ccc",
            borderColor: "#888",
          }}
        />
        Not touched
      </span>
    </div>
  );
}

function Graph({ commitObjs, timelines, layout, onMove, onLeave }) {
  const { mainY, fileHeaders, totalHeight, totalWidth, commitX } = layout;

  return (
    <svg
      width={totalWidth}
      height={totalHeight}
      viewBox={`0 0 ${totalWidth} ${totalHeight}`}
      style={{ display: "block" }}
    >
      {commitObjs.map((c, i) => (
        <text
          key={`cl-${i}`}
          x={commitX(i)}
          y={18}
          textAnchor="middle"
          style={styles.commitLabel}
        >
          {c.label}
        </text>
      ))}

      {fileHeaders.map((fh) => (
        <text key={fh.file} x={12} y={fh.y + 8} style={styles.fileLabel}>
          {fh.file}
        </text>
      ))}

      {timelines.map((t) => (
        <MethodRow
          key={t.key}
          timeline={t}
          yMain={mainY[t.key]}
          commitX={commitX}
          totalCommits={commitObjs.length}
          commitObjs={commitObjs}
          onMove={onMove}
          onLeave={onLeave}
        />
      ))}
    </svg>
  );
}

function computeLineSegments(colors, totalCommits, commitX, lineStartX, lineEndX) {
  if (totalCommits === 0 || !colors || colors.length === 0) {
    return [{ x1: lineStartX, x2: lineEndX, color: "gray" }];
  }
  const anchorGap = LAYOUT.COMMIT_WIDTH / 2;
  const segments = [];
  let segStart = lineStartX;
  let currentColor = colors[0];
  for (let i = 1; i < totalCommits; i++) {
    if (colors[i] !== currentColor) {
      const boundary = commitX(i) - anchorGap;
      segments.push({ x1: segStart, x2: boundary, color: currentColor });
      segStart = boundary;
      currentColor = colors[i];
    }
  }
  segments.push({ x1: segStart, x2: lineEndX, color: currentColor });
  return segments;
}

function MethodRow({ timeline, yMain, commitX, totalCommits, commitObjs, onMove, onLeave }) {
  const lineStartX = LAYOUT.LEFT_LABEL_WIDTH;
  const lineEndX =
    totalCommits > 0
      ? commitX(totalCommits - 1) + LAYOUT.COMMIT_WIDTH / 2
      : lineStartX + 1;

  const lineSegments = computeLineSegments(
    timeline.lineColorAt,
    totalCommits,
    commitX,
    lineStartX,
    lineEndX,
  );

  return (
    <g>
      <text x={22} y={yMain + 4} style={styles.methodLabel}>
        {timeline.method}
      </text>
      {lineSegments.map((seg, i) => (
        <line
          key={`seg-${i}`}
          x1={seg.x1}
          y1={yMain}
          x2={seg.x2}
          y2={yMain}
          stroke={seg.color === "current" ? STATE_META.merged.stroke : "#888780"}
          strokeWidth={seg.color === "current" ? 1.8 : 1.2}
        />
      ))}
      {timeline.untouched.map((ci) => (
        <g
          key={`u-${ci}`}
          onMouseMove={(e) =>
            onMove(
              {
                type: "untouched",
                file: timeline.file,
                method: timeline.method,
                commitLabel: commitObjs[ci]?.label,
              },
              e,
            )
          }
          onMouseLeave={onLeave}
        >
          <circle
            cx={commitX(ci)}
            cy={yMain}
            r={4}
            fill="#ccc"
            stroke="#888"
            strokeWidth={0.8}
          />
          <circle cx={commitX(ci)} cy={yMain} r={10} fill="transparent" />
        </g>
      ))}
      {timeline.attempts.map((att, ai) => (
        <AttemptBranch
          key={`a-${ai}`}
          att={att}
          yMain={yMain}
          commitX={commitX}
          commitObjs={commitObjs}
          totalCommits={totalCommits}
          file={timeline.file}
          method={timeline.method}
          onMove={onMove}
          onLeave={onLeave}
        />
      ))}
    </g>
  );
}

function AttemptBranch({ att, yMain, commitX, commitObjs, totalCommits, file, method, onMove, onLeave }) {
  const meta = STATE_META[att.state];
  const dir = meta.direction;
  const peakY = yMain + dir * LAYOUT.BRANCH_HEIGHT;

  const startCi = att.commits[0];
  const lastTouchCi = att.commits[att.commits.length - 1];
  const xFirst = commitX(startCi);
  const anchorGap = LAYOUT.COMMIT_WIDTH / 2;
  const xStart = xFirst - anchorGap;

  let xPeakEnd;
  let xClose;
  if (att.state === "merged" && att.mergePoint != null) {
    xPeakEnd = commitX(att.mergePoint - 1);
    xClose = commitX(att.mergePoint) - anchorGap;
  } else if (att.state === "scrapped") {
    xPeakEnd = commitX(lastTouchCi);
    xClose = xPeakEnd + anchorGap;
  } else {
    const lastCi = Math.max(lastTouchCi, totalCommits - 1);
    xPeakEnd = commitX(lastCi);
    xClose = xPeakEnd + anchorGap;
  }

  let d = `M ${xStart},${yMain}`;
  d += ` C ${(xStart + xFirst) / 2},${yMain} ${(xStart + xFirst) / 2},${peakY} ${xFirst},${peakY}`;
  if (xPeakEnd > xFirst) d += ` L ${xPeakEnd},${peakY}`;
  if (meta.close) {
    d += ` C ${(xPeakEnd + xClose) / 2},${peakY} ${(xPeakEnd + xClose) / 2},${yMain} ${xClose},${yMain}`;
  } else if (att.state === "scrapped" && xClose > xPeakEnd) {
    d += ` L ${xClose},${peakY}`;
  }

  const markerX = meta.marker === "x" ? xClose : null;
  const markerY = peakY + dir * 10;

  return (
    <g>
      <path
        d={d}
        fill="none"
        stroke={meta.stroke}
        strokeWidth={1.8}
        strokeDasharray={meta.dashed ? "4 3" : undefined}
      />
      {att.commits.map((ci, k) => {
        const payload = {
          type: "attempt",
          state: att.state,
          file,
          method,
          commitLabel: commitObjs[ci]?.label,
          block: att.blocks[k] || att.block,
        };
        return (
          <g
            key={`n-${ci}`}
            onMouseMove={(e) => onMove(payload, e)}
            onMouseLeave={onLeave}
            style={{ cursor: "pointer" }}
          >
            <circle cx={commitX(ci)} cy={peakY} r={5} fill={meta.fill} stroke={meta.stroke} strokeWidth={1.5} />
            <circle cx={commitX(ci)} cy={peakY} r={12} fill="transparent" />
          </g>
        );
      })}
      {(att.noiseCommits || []).map((ci) => {
        const payload = {
          type: "branchNoise",
          state: att.state,
          file,
          method,
          commitLabel: commitObjs[ci]?.label,
        };
        return (
          <g
            key={`nn-${ci}`}
            onMouseMove={(e) => onMove(payload, e)}
            onMouseLeave={onLeave}
            style={{ cursor: "pointer" }}
          >
            <circle
              cx={commitX(ci)}
              cy={peakY}
              r={3.5}
              fill="var(--cg-surface)"
              stroke={meta.stroke}
              strokeWidth={1.2}
            />
            <circle cx={commitX(ci)} cy={peakY} r={10} fill="transparent" />
          </g>
        );
      })}
      {markerX != null && (
        <g stroke={meta.stroke} strokeWidth={2}>
          <line x1={markerX - 5} y1={markerY - 5} x2={markerX + 5} y2={markerY + 5} />
          <line x1={markerX + 5} y1={markerY - 5} x2={markerX - 5} y2={markerY + 5} />
        </g>
      )}
    </g>
  );
}

function Tooltip({ payload, pos }) {
  const [adjusted, setAdjusted] = useState({ left: pos.x + 14, top: pos.y + 14 });
  const ref = useRef(null);

  useEffect(() => {
    if (!ref.current) return;
    const rect = ref.current.getBoundingClientRect();
    const pad = 14;
    let left = pos.x + pad;
    let top = pos.y + pad;
    if (left + rect.width > window.innerWidth - 10) left = pos.x - rect.width - pad;
    if (top + rect.height > window.innerHeight - 10) top = pos.y - rect.height - pad;
    setAdjusted({ left, top });
  }, [pos.x, pos.y, payload]);

  if (payload.type === "untouched") {
    return (
      <div ref={ref} style={{ ...styles.tooltip, left: adjusted.left, top: adjusted.top }}>
        <div style={styles.tooltipHeader}>{payload.file}: {payload.method}</div>
        <div style={styles.tooltipCommit}>{payload.commitLabel}</div>
        <div style={{ ...styles.tooltipField, color: "var(--cg-text-muted)" }}>
          Not touched in this commit.
        </div>
      </div>
    );
  }

  if (payload.type === "branchNoise") {
    const m = STATE_META[payload.state];
    return (
      <div ref={ref} style={{ ...styles.tooltip, left: adjusted.left, top: adjusted.top }}>
        <div style={{ ...styles.tooltipStatus, background: `var(${m.fillVar})`, color: m.stroke, border: `1px solid ${m.stroke}` }}>
          {m.label}
        </div>
        <div style={styles.tooltipHeader}>{payload.file}: {payload.method}</div>
        <div style={styles.tooltipCommit}>{payload.commitLabel}</div>
        <div style={{ ...styles.tooltipField, color: "var(--cg-text-muted)" }}>
          No logic change in this commit — branch continues.
        </div>
      </div>
    );
  }

  const meta = STATE_META[payload.state];
  const orderedFields = ["approach removed", "replaced with", "logic changes", "minor changes"];

  return (
    <div ref={ref} style={{ ...styles.tooltip, left: adjusted.left, top: adjusted.top }}>
      <div style={{ ...styles.tooltipStatus, background: `var(${meta.fillVar})`, color: meta.stroke, border: `1px solid ${meta.stroke}` }}>
        {meta.label}
      </div>
      <div style={styles.tooltipHeader}>{payload.file}: {payload.method}</div>
      <div style={styles.tooltipCommit}>{payload.commitLabel}</div>
      {orderedFields.map((f) =>
        payload.block?.fields?.[f] ? (
          <div key={f} style={styles.tooltipField}>
            <span style={styles.tooltipFieldName}>{capitalize(f)}:</span>{" "}
            {payload.block.fields[f]}
          </div>
        ) : null,
      )}
    </div>
  );
}

function capitalize(s) {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
const globalCss = `
.cg-root {
  --cg-surface: #ffffff;
  --cg-border: rgba(60, 52, 30, 0.15);
  --cg-text: #4b5563;
  --cg-text-muted: #9ca3af;
  --cg-text-faint: #9ca3af;
  --merged-fill: #dcfce7;
  --scrapped-fill: #fee2e2;
  --progress-fill: #ede9fe;
  --surface: #ffffff;
}
@media (prefers-color-scheme: dark) {
  .cg-root {
    --cg-surface: #25251f;
    --cg-border: rgba(255, 255, 255, 0.12);
    --cg-text: #e8e6dc;
    --cg-text-muted: #b4b2a9;
    --cg-text-faint: #888780;
    --merged-fill: #085041;
    --scrapped-fill: #501313;
    --progress-fill: #3C3489;
    --surface: #25251f;
  }
}
`;

const styles = {
  root: {
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
    color: "var(--cg-text)",
    fontSize: 13,
    display: "flex",
    flexDirection: "column",
    height: "100%",
  },
  header: {
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    marginBottom: 6,
  },
  title: {
    fontSize: 11,
    fontWeight: 400,
    color: "#9ca3af",
    textTransform: "uppercase",
    letterSpacing: "0.05em",
  },
  loading: { fontSize: 11, color: "var(--cg-text-muted)" },
  legend: {
    display: "flex",
    gap: 12,
    flexWrap: "wrap",
    justifyContent: "center",
    marginBottom: 8,
    fontSize: 11,
    color: "var(--cg-text-muted)",
  },
  legendItem: { display: "inline-flex", alignItems: "center", gap: 4 },
  legendDot: {
    display: "inline-block",
    width: 10,
    height: 10,
    borderRadius: "50%",
    border: "1.5px solid",
  },
  scroll: { overflow: "auto", flex: 1, minHeight: 0 },
  empty: {
    padding: "32px 16px",
    textAlign: "center",
    color: "var(--cg-text-muted)",
    fontSize: 12,
  },
  methodLabel: { fontSize: 11, fontWeight: 500, fill: "var(--cg-text)" },
  fileLabel: {
    fontSize: 10,
    fill: "var(--cg-text-faint)",
    textTransform: "uppercase",
    letterSpacing: "0.5px",
  },
  commitLabel: { fontSize: 10, fill: "var(--cg-text-faint)" },
  tooltip: {
    position: "fixed",
    background: "var(--cg-surface)",
    border: "1px solid var(--cg-border)",
    borderRadius: 8,
    padding: "10px 12px",
    maxWidth: 340,
    fontSize: 12,
    lineHeight: 1.5,
    boxShadow: "0 4px 12px rgba(0,0,0,0.15)",
    pointerEvents: "none",
    zIndex: 1000,
  },
  tooltipStatus: {
    display: "inline-block",
    padding: "1px 6px",
    borderRadius: 4,
    fontSize: 10,
    fontWeight: 500,
    textTransform: "uppercase",
    letterSpacing: "0.5px",
    marginBottom: 6,
  },
  tooltipHeader: { fontWeight: 500, marginBottom: 4 },
  tooltipCommit: { fontSize: 11, color: "var(--cg-text-muted)", marginBottom: 6 },
  tooltipField: { marginTop: 4 },
  tooltipFieldName: { fontWeight: 500, color: "var(--cg-text-muted)" },
};
