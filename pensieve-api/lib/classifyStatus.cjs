"use strict";


const FLAG_STRUGGLE_TYPES = new Set([
  "Struggling with code burst",
  "Low effort/big accuracy jumps",
]);

function detectFlag(struggleType) {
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


function classifyStatus({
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

  // Chained "ever flagged" signal: true if flagged this assignment OR the
  // previous assignment's stored entry was already ever-flagged. Persisted
  // forward every assignment, so it survives any number of clean assignments
  // in between.
  const everFlagged = currentFlagged || Boolean(history?.everFlagged);

  // Asterisk-worthy repeat ("At Risk*" / "Needs Help*" base condition):
  // flagged THIS assignment, and flagged at some earlier point too (need
  // not be consecutive). A student who is clean today is never starred,
  // regardless of history.
  const repeatFlagged = currentFlagged && Boolean(history?.everFlagged);

  // Stricter case ("Needs Help*"): flagged this assignment AND the
  // immediately preceding one — escalates the label itself to needs_help.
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

  // --- No flag this assignment: repeatFlagged is always false below ---
  // (currentFlagged is false in every branch from here on).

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

module.exports = { classifyStatus, detectFlag };
