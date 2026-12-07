
const FLAG_STRUGGLE_TYPES = new Set([
  "Struggling with code burst",
  "Low effort/big accuracy jumps",
]);

export function detectFlag(struggleType) {
  if (!struggleType) return { flagged: false, flagReason: null };
  const trimmed = struggleType.trim();
  if (FLAG_STRUGGLE_TYPES.has(trimmed)) {
    const isBurst = trimmed.toLowerCase().includes("code burst");
    return {
      flagged: true,
      flagReason: isBurst
        ? "Burst detected on current assignment (large code addition in short time)"
        : "Non-incremental activity detected on current assignment (low effort with high similarity jump)",
    };
  }
  return { flagged: false, flagReason: null };
}


function getUrgency(daysUntilDue) {
  if (typeof daysUntilDue !== "number") return 1.5;
  if (daysUntilDue > 5) return 1.0;
  if (daysUntilDue > 2) return 1.5;
  return 2.0;
}


function buildRawSignals({ totalActiveMinutes, avgSim, lastCommitTimeSec, totalCommitCount }) {
  const now = Date.now() / 1000;
  const activeHours = typeof totalActiveMinutes === "number"
    ? Math.round((totalActiveMinutes / 60) * 10) / 10
    : null;
  const simRounded = typeof avgSim === "number" ? Math.round(avgSim) : null;
  const silenceDays = typeof lastCommitTimeSec === "number"
    ? Math.floor((now - lastCommitTimeSec) / 86400)
    : null;

  return [
    activeHours !== null ? `~${activeHours}h active (estimated from commits)` : null,
    simRounded !== null ? `${simRounded}% solution similarity` : "similarity not yet computed",
    silenceDays !== null ? `last commit ${silenceDays}d ago` : null,
    typeof totalCommitCount === "number" ? `${totalCommitCount} commit(s)` : null,
  ].filter(Boolean).join(" · ");
}

// ---------- Main classifier ----------
//
// Inputs:
//   totalActiveMinutes  — from backend sim summary
//   avgSim              — averageSimilarity from backend (0-100)
//   lastCommitTimeSec   — Unix timestamp of most recent commit
//   totalCommitCount    — total commits in repo
//   daysUntilDue        — computed from /api/due-dates for current assignment
//   struggleType        — original backend struggleType string (used for flag detection)
//   history             — { label, flagged, flagReason, wasNeedsHelp, everFlagged } from previous assignment (or null)
//   currentEntry        — { label, flagged, flagReason, wasNeedsHelp, everFlagged } from current assignment existing history (or null)
//
// Returns: { label, reason, flagged, flagReason, everFlagged, repeatFlagged }

export function classifyStatus({
  totalActiveMinutes,
  avgSim,
  lastCommitTimeSec,
  totalCommitCount,
  daysUntilDue,
  struggleType,
  history = null,
  currentEntry = null,
}) {
  const sim = typeof avgSim === "number" ? avgSim : null;
  const now = Date.now() / 1000;
  const daysSinceLastCommit = typeof lastCommitTimeSec === "number"
    ? (now - lastCommitTimeSec) / 86400
    : null;

  const urgency = getUrgency(daysUntilDue);
  const activeThresholdHigh = 90 / urgency;
  const activeThresholdLow  = 30 / urgency;
  const simThreshold = 50;
  const silenceThresholdDays = 3 / urgency;

  const rawSignals = buildRawSignals({
    totalActiveMinutes,
    avgSim,
    lastCommitTimeSec,
    totalCommitCount,
  });

  const { flagged: currentFlagged, flagReason: currentFlagReason } = detectFlag(struggleType);
  const everFlagged = currentFlagged || Boolean(history?.everFlagged);
  const repeatFlagged = currentFlagged && Boolean(history?.everFlagged);
  const consecutiveFlagged = currentFlagged && history?.flagged === true;
  if (currentEntry?.wasNeedsHelp && currentEntry?.flagged) {
    return {
      label: "needs_help",
      reason: rawSignals,
      flagged: true,
      flagReason: currentEntry.flagReason || currentFlagReason,
      everFlagged,
      repeatFlagged,
    };
  }

  const lockedAtRisk = Boolean(currentEntry?.flagged) && !currentEntry?.wasNeedsHelp;
  const carriedFromPrev =
    history?.label === "needs_help" ||
    Boolean(history?.wasNeedsHelp) ||
    history?.flagged === true;
  const carriedFlag = history?.flagged === true;
  const carriedFlagReason = history?.flagReason || null;

  const flagged = currentFlagged || carriedFlag;
  const flagReason = currentFlagged
    ? currentFlagReason
    : carriedFlag
    ? (() => {
        const isBurst = (carriedFlagReason || "").toLowerCase().includes("burst");
        return isBurst
          ? "Flagged on previous assignment (burst detected — large code addition in short time). No new non-incremental activity on current assignment."
          : "Flagged on previous assignment (low effort with high similarity jump). No new non-incremental activity on current assignment.";
      })()
    : null;

  // --- Label computation ---
  const prevWasNeedsHelpWithFlag = (history?.label === "needs_help" || Boolean(history?.wasNeedsHelp)) && history?.flagged;

  if (flagged) {
    const welfareAlsoBad =
      (sim !== null && sim < simThreshold && totalActiveMinutes >= activeThresholdHigh) ||
      (sim !== null && sim < simThreshold && typeof daysUntilDue === "number" && daysUntilDue <= 1);

    if (welfareAlsoBad || prevWasNeedsHelpWithFlag || consecutiveFlagged) {
      return {
        label: "needs_help",
        reason: welfareAlsoBad
          ? `Putting in time but not converging on a solution. ${rawSignals}`
          : consecutiveFlagged
          ? `Flagged on both this and the immediately preceding assignment — recurring pattern. ${rawSignals}`
          : rawSignals,
        flagged,
        flagReason,
        everFlagged,
        repeatFlagged,
      };
    }

    return {
      label: "at_risk",
      reason: rawSignals,
      flagged,
      flagReason,
      everFlagged,
      repeatFlagged,
    };
  }
  if (lockedAtRisk) {
    return {
      label: "at_risk",
      reason: rawSignals,
      flagged: true,
      flagReason: currentEntry?.flagReason || null,
      everFlagged,
      repeatFlagged: false,
    };
  }


  if (
    totalActiveMinutes >= activeThresholdHigh &&
    sim !== null &&
    sim < simThreshold
  ) {
    return {
      label: "needs_help",
      reason: `Putting in time but not converging on a solution. ${rawSignals}`,
      flagged: false,
      flagReason: null,
      everFlagged,
      repeatFlagged: false,
    };
  }

  if (
    sim !== null &&
    sim < simThreshold &&
    typeof daysUntilDue === "number" &&
    daysUntilDue <= 1
  ) {
    return {
      label: "needs_help",
      reason: `Low similarity with deadline approaching. ${rawSignals}`,
      flagged: false,
      flagReason: null,
      everFlagged,
      repeatFlagged: false,
    };
  }

  if (totalActiveMinutes < activeThresholdLow && sim !== null && sim < simThreshold) {
    return {
      label: "at_risk",
      reason: `Very little activity so far. ${rawSignals}`,
      flagged: false,
      flagReason: null,
      everFlagged,
      repeatFlagged: false,
    };
  }

  if (
    daysSinceLastCommit !== null &&
    daysSinceLastCommit > silenceThresholdDays &&
    sim !== null &&
    sim < simThreshold
  ) {
    return {
      label: "at_risk",
      reason: `No recent commits despite low similarity. ${rawSignals}`,
      flagged: false,
      flagReason: null,
      everFlagged,
      repeatFlagged: false,
    };
  }

  if (
    totalCommitCount <= 1 &&
    typeof daysUntilDue === "number" &&
    daysUntilDue <= 1
  ) {
    return {
      label: "at_risk",
      reason: `Barely started with deadline approaching. ${rawSignals}`,
      flagged: false,
      flagReason: null,
      everFlagged,
      repeatFlagged: false,
    };
  }

  if (carriedFromPrev) {
    return {
      label: "at_risk",
      reason: rawSignals,
      flagged: false,
      flagReason: null,
      everFlagged,
      repeatFlagged: false,
    };
  }

  return {
    label: "on_track",
    reason: `No concerns flagged. ${rawSignals}`,
    flagged: false,
    flagReason: null,
    everFlagged,
    repeatFlagged: false,
  };
}
