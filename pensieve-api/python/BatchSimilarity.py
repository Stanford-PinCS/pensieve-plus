import argparse
import csv
import json
import math
import os
import shlex
import subprocess
import sys
import hashlib
import pickle
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from statistics import median
from typing import List, Dict, Any, Tuple, Optional

try:
    from zoneinfo import ZoneInfo
except Exception:
    ZoneInfo = None 

try:
    from tqdm import tqdm
    _HAS_TQDM = True
except Exception:
    _HAS_TQDM = False


MIN_BURST_LINES = 5
BIG_JUMP_DELTA = 0.3


def verify_codesim_is_similarity(codesim_path: Path) -> None:
    p = subprocess.run([sys.executable, str(codesim_path), "-h"],
                       capture_output=True, text=True, timeout=20)
    out = (p.stdout or "") + (p.stderr or "")
    if "--code-a" not in out or "--code-b" not in out or "--methods" not in out:
        raise SystemExit(
            f"--codesim does not look like the similarity script:\n{codesim_path}\n"
            f"(help output lacks --code-a/--code-b/--methods)."
        )


def find_student_dirs(root: Path) -> List[Path]:
    return sorted([p for p in root.iterdir() if p.is_dir()])


def within_max_depth(base: Path, cand: Path, max_depth: int) -> bool:
    try:
        rel = cand.relative_to(base)
    except ValueError:
        return False
    return len(rel.parts) <= max_depth


def pick_best_match(paths: List[Path]) -> Path:
    paths = sorted(paths, key=lambda p: (-p.stat().st_mtime, len(str(p))))
    return paths[0]


def find_target_file(student_dir: Path, target: str, max_depth: int) -> Optional[Path]:
    candidates = [
        p for p in student_dir.rglob(target)
        if p.is_file() and within_max_depth(student_dir, p, max_depth)
    ]
    if not candidates:
        return None
    if len(candidates) == 1:
        return candidates[0]
    return pick_best_match(candidates)


def enumerate_solution_variants(solutions_root: Path, filename: str) -> List[Path]:
    single = solutions_root / filename
    variants_dir = solutions_root / filename
    out: List[Path] = []
    if single.is_file():
        out.append(single)
    if variants_dir.is_dir():
        for p in sorted(variants_dir.iterdir()):
            if p.is_file():
                out.append(p)
    return out


def load_plan(plan_path: Optional[Path], targets: List[str], methods: List[str]) -> Dict[str, List[str]]:
    if plan_path is None:
        if not targets or not methods:
            return {}
        return {t: list(methods) for t in targets}
    data = json.loads(plan_path.read_text(encoding="utf-8"))
    plan: Dict[str, List[str]] = {}
    for k, v in data.items():
        if not isinstance(k, str) or not isinstance(v, list) or not all(isinstance(x, str) for x in v):
            raise SystemExit(f"--plan must map filenames to list of method names. Bad entry for {k!r}: {v!r}")
        plan[k] = v
    return plan


def write_csv(path: Path, rows: List[Dict[str, Any]], fieldnames: List[str]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=fieldnames, extrasaction="ignore")
        w.writeheader()
        w.writerows(rows)


@dataclass
class TouchCommit:
    commit: str
    dt: datetime
    subject: str
    lines_added: int
    lines_deleted: int
    content: str


def _git(repo: Path, args: List[str], timeout_s: int = 60) -> str:
    try:
        p = subprocess.run(
            ["git", "-C", str(repo), *args],
            capture_output=True,
            text=True,
            timeout=timeout_s,
        )
    except Exception:
        return ""
    if p.returncode != 0:
        return ""
    return p.stdout


def find_repo_root(start: Path, max_up: int = 25) -> Optional[Path]:
    p = start if start.is_dir() else start.parent
    for _ in range(max_up):
        if (p / ".git").exists():
            return p
        if p.parent == p:
            break
        p = p.parent
    return None


def list_commits_touching_file(
    repo: Path,
    relpath: str,
    use_follow: bool = True,
    max_count: Optional[int] = None
) -> List[Tuple[str, int, str]]:
    pretty = "%H%x09%at%x09%s"
    args = ["log", "--pretty=format:" + pretty]
    if use_follow:
        args.append("--follow")
    if max_count:
        args += [f"--max-count={max_count}"]
    args += ["--", relpath]
    out = _git(repo, args, timeout_s=60).strip()
    if not out:
        return []
    rows = []
    for line in out.splitlines():
        parts = line.split("\t", 2)
        if len(parts) != 3:
            continue
        h, at, subj = parts
        try:
            rows.append((h, int(at), subj))
        except Exception:
            continue
    return rows


def numstat_for_file(repo: Path, commit: str, relpath: str) -> Tuple[int, int]:
    out = _git(repo, ["show", "--numstat", "--format=", commit, "--", relpath], timeout_s=60).strip()
    if not out:
        return (0, 0)
    line = out.splitlines()[0]
    parts = line.split("\t")
    if len(parts) < 2:
        return (0, 0)
    a, d = parts[0], parts[1]
    if a == "-" or d == "-":
        return (0, 0)
    try:
        return (int(a), int(d))
    except Exception:
        return (0, 0)


def file_content_at_commit(repo: Path, commit: str, relpath: str, max_bytes: int = 2_000_000) -> str:
    try:
        p = subprocess.run(
            ["git", "-C", str(repo), "show", f"{commit}:{relpath}"],
            capture_output=True,
            text=True,
        )
    except Exception:
        return ""
    if p.returncode != 0:
        return ""
    s = p.stdout
    if len(s.encode("utf-8", errors="ignore")) > max_bytes:
        return s[:max_bytes]
    return s


def parse_date_yyyy_mm_dd(s: str, tz: str) -> datetime:
    if ZoneInfo is None:
        raise SystemExit("Python zoneinfo not available; upgrade Python or install tzdata.")
    z = ZoneInfo(tz)
    dt = datetime.strptime(s, "%Y-%m-%d")
    return dt.replace(tzinfo=z)


def day_number(commit_dt: datetime, release_dt: datetime) -> int:
    return (commit_dt.date() - release_dt.date()).days + 1


def assign_sessions_and_work_minutes(
    commits: List[TouchCommit],
    gap_minutes: float = 30.0
) -> Tuple[List[int], Dict[int, float]]:
    if not commits:
        return [], {}

    session_ids = [0]
    work_minutes = defaultdict(float)

    sid = 0
    for i in range(1, len(commits)):
        gap = (commits[i].dt - commits[i - 1].dt).total_seconds() / 60.0
        if gap < 0:
            gap = 0.0

        if gap >= gap_minutes:
            sid += 1
            session_ids.append(sid)
        else:
            session_ids.append(sid)
            work_minutes[sid] += gap

    _ = work_minutes[0]
    return session_ids, dict(work_minutes)


def detect_code_bursts(
    commits: List[TouchCommit],
    gap_minutes: List[float],
    z: float = 2.0,
    speed_cps: float = 5.0,
    min_lines_added: int = MIN_BURST_LINES,
) -> List[bool]:
    n = len(commits)
    if n < 2:
        return [False] * n

    las = [c.lines_added for c in commits]
    mean_la = sum(las) / len(las)
    var = sum((x - mean_la) ** 2 for x in las) / len(las)
    std_la = math.sqrt(var)

    gvals = [g for g in gap_minutes[1:] if g is not None and g == g and g > 0]
    med_gap = median(gvals) if gvals else 1.0

    burst = [False] * n
    for i in range(1, n):
        la = commits[i].lines_added
        g = gap_minutes[i]
        if g is None or g != g:
            continue
        g = max(g, 0.01)

        if la >= min_lines_added and std_la > 0:
            if la > mean_la + z * std_la and g < (med_gap / 2.0):
                burst[i] = True

        if la >= min_lines_added:
            chars_per_line_avg = 50.0
            total_chars = la * chars_per_line_avg
            cps = total_chars / (g * 60.0)
            if cps > speed_cps:
                burst[i] = True

    return burst


def detect_big_jumps(similarities: List[float], jump_threshold: float = BIG_JUMP_DELTA) -> List[bool]:
    out = [False] * len(similarities)
    for i in range(1, len(similarities)):
        if (similarities[i] - similarities[i - 1]) >= jump_threshold:
            out[i] = True
    return out

def _sha1_bytes(b: bytes) -> str:
    return hashlib.sha1(b).hexdigest()


def _cache_key(*parts: str) -> str:
    return _sha1_bytes("||".join(parts).encode("utf-8", errors="ignore"))


def _cache_path(cache_dir: Path, key: str) -> Path:
    return cache_dir / key[:2] / f"{key}.pkl"


def _cache_get(cache_dir: Optional[Path], key: str):
    if not cache_dir:
        return None
    p = _cache_path(cache_dir, key)
    if not p.exists():
        return None
    try:
        with p.open("rb") as f:
            return pickle.load(f)
    except Exception:
        return None


def _cache_put(cache_dir: Optional[Path], key: str, obj) -> None:
    if not cache_dir:
        return
    p = _cache_path(cache_dir, key)
    p.parent.mkdir(parents=True, exist_ok=True)
    try:
        with p.open("wb") as f:
            pickle.dump(obj, f, protocol=pickle.HIGHEST_PROTOCOL)
    except Exception:
        pass


def main():
    ap = argparse.ArgumentParser(
        description="Batch runner for CodeSimilarity.py -> per-method CSV + sessions/bursts/jumps. (FAST CACHED VERSION)"
    )
    ap.add_argument("--root", required=True, type=Path)
    ap.add_argument("--solutions", required=True, type=Path)
    ap.add_argument("--targets", nargs="+", default=[])
    ap.add_argument("--methods", nargs="+", default=[])
    ap.add_argument("--plan", type=Path, default=None)
    ap.add_argument("--codesim", required=True, type=Path)

    ap.add_argument("--out", required=True, type=Path)
    ap.add_argument("--averages-out", type=Path, default=None)

    ap.add_argument("--codesim-args", type=str, default="")
    ap.add_argument("--max-depth", type=int, default=3)
    ap.add_argument("--only-below-threshold", action="store_true")
    ap.add_argument("--score-threshold", type=float, default=None)
    ap.add_argument("--audit-json-dir", type=Path, default=None)
    ap.add_argument("--stderr-dir", type=Path, default=None)
    ap.add_argument("--timeout", type=int, default=240)
    ap.add_argument("--debug", action="store_true")
    ap.add_argument("--workers", type=int, default=4)
    ap.add_argument("--inproc", action="store_true", help="REQUIRED in this cached version.")
    ap.add_argument("--cache-dir", type=Path, default=None, help="Optional disk cache directory for prepared embeddings.")

    ap.add_argument("--sessions-csv", type=Path, default=None)
    ap.add_argument("--bursts-csv", type=Path, default=None)
    ap.add_argument("--jumps-csv", type=Path, default=None)

    ap.add_argument("--release-date", type=str, default=None)
    ap.add_argument("--due-date", type=str, default=None)
    ap.add_argument("--tz", type=str, default="America/Los_Angeles")
    ap.add_argument("--session-gap-min", type=float, default=30.0)
    ap.add_argument("--jump-threshold", type=float, default=BIG_JUMP_DELTA)
    ap.add_argument("--burst-z", type=float, default=2.0)
    ap.add_argument("--burst-speed-cps", type=float, default=5.0)
    ap.add_argument("--max-commits-per-file", type=int, default=0)
    ap.add_argument("--git-no-follow", action="store_true")
    ap.add_argument("--timeline-only-within-window", action="store_true")

    args = ap.parse_args()

    if not args.inproc:
        raise SystemExit("This fast cached version requires --inproc (so we can reuse SimilarityEngine.prepare()).")

    if not args.root.is_dir():
        raise SystemExit(f"--root not a directory: {args.root}")
    if not args.solutions.is_dir():
        raise SystemExit(f"--solutions not a directory: {args.solutions}")
    if not args.codesim.is_file():
        raise SystemExit(f"--codesim not a file: {args.codesim}")

    verify_codesim_is_similarity(args.codesim)

    plan = load_plan(args.plan, args.targets, args.methods)
    if not plan:
        raise SystemExit("No targets/methods found. Provide --plan OR --targets with --methods.")

    extra_args = shlex.split(args.codesim_args) if args.codesim_args else []
    parse_map = {extra_args[i]: extra_args[i + 1] for i in range(0, len(extra_args) - 1) if extra_args[i].startswith("--")}

    students = find_student_dirs(args.root)

    if args.audit_json_dir:
        args.audit_json_dir.mkdir(parents=True, exist_ok=True)
    if args.stderr_dir:
        args.stderr_dir.mkdir(parents=True, exist_ok=True)
    if args.cache_dir:
        args.cache_dir.mkdir(parents=True, exist_ok=True)

    release_dt: Optional[datetime] = None
    due_dt: Optional[datetime] = None
    if args.release_date:
        release_dt = parse_date_yyyy_mm_dd(args.release_date, args.tz)
    if args.due_date:
        due_dt = parse_date_yyyy_mm_dd(args.due_date, args.tz)

    want_sessions = args.sessions_csv is not None
    want_bursts = args.bursts_csv is not None
    want_jumps = args.jumps_csv is not None

    fields = [
        "student", "file", "method",
        "score", "score_percent", "status",
        "a_stub", "b_stub", "a_body_len", "b_body_len",
        "header_match_score", "student_relpath",
        "codesim_overall_percent", "codesim_threshold",
        "codesim_weights_header", "codesim_weights_body",
        "model_or_backend",
        "best_solution_variant",
    ]

    sessions_fields = [
        "student", "file",
        "repo_root", "student_relpath",
        "sessions_count",
        "session_commit_counts",
        "session_work_minutes",
        "total_work_minutes",
        "first_commit_time_iso",
        "last_commit_time_iso",
    ]

    bursts_fields = [
        "student", "file",
        "repo_root", "student_relpath",
        "commit_hash", "commit_time_iso", "commit_subject",
        "day_number", "session_id",
        "session_commit_count", "session_commit_index",
        "gap_minutes",
        "lines_added", "lines_deleted",
        "chars_per_second_est",
        "similarity_start", "similarity_overall", "delta_similarity",
        "best_solution_variant",
    ]

    jumps_fields = [
        "student", "file",
        "repo_root", "student_relpath",
        "commit_hash", "commit_time_iso", "commit_subject",
        "day_number", "session_id",
        "session_commit_count", "session_commit_index",
        "from_similarity", "to_similarity", "delta_similarity",
        "best_solution_variant",
    ]

    totals = defaultdict(float)
    counts = defaultdict(int)

    sessions_rows: List[Dict[str, Any]] = []
    bursts_rows: List[Dict[str, Any]] = []
    jumps_rows: List[Dict[str, Any]] = []

    # Import CodeSimilarity module once and build one engine shared across threads
    import importlib.util
    spec = importlib.util.spec_from_file_location("codesim_mod", str(args.codesim))
    codesim_mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(codesim_mod)

    local_model = parse_map.get("--local-model", "jinaai/jina-embeddings-v2-base-code")
    device = parse_map.get("--device", None)
    batch_size = int(parse_map.get("--batch-size", "64"))
    max_chars = int(parse_map.get("--max-chars-per-body", "0")) or None

    engine = codesim_mod.SimilarityEngine(
        local_model=local_model,
        device=device,
        batch_size=batch_size,
        max_chars_per_body=max_chars
    )

    threshold = float(parse_map.get("--threshold", "0.6"))
    w_header = float(parse_map.get("--w-header", "0.0"))
    w_body = float(parse_map.get("--w-body", "1.0"))
    debug_flag = ("--debug" in extra_args) or args.debug

    def header_score(hA: str, hB: str) -> float:
        import re as _re
        def parse_sig(h: str):
            m = _re.search(r"(~?[_A-Za-z]\w*)\s*\(", h or "")
            name = m.group(1) if m else ""
            pm = _re.search(r"\((.*)\)", h or "", flags=_re.S)
            params = (pm.group(1).strip() if pm else "")
            cnt = 0 if params == "" else len([p for p in params.split(",") if p.strip() != ""])
            return name, cnt
        n1, c1 = parse_sig(hA)
        n2, c2 = parse_sig(hB)
        if not n1 or not n2 or n1 != n2:
            return 0.0
        return 1.0 if c1 == c2 else 0.5
    prepared_solution_cache: Dict[Tuple[str, str], Any] = {}

    def prepare_with_disk_cache(code_text: str, methods: List[str], cache_namespace: str) -> Any:
        key = _cache_key(
            "prep_v1",
            cache_namespace,
            ",".join(methods),
            f"thr={threshold}|wh={w_header}|wb={w_body}|maxchars={max_chars}|model={local_model}|bs={batch_size}"
        )
        hit = _cache_get(args.cache_dir, key)
        if hit is not None:
            return hit

        prep = engine.prepare(code_text, methods)
        _cache_put(args.cache_dir, key, prep)
        return prep

    def prepare_solution_variants(filename: str, solution_variants: List[Path], methods: List[str]) -> List[Tuple[Path, Any]]:
        prepared: List[Tuple[Path, Any]] = []
        for sol in solution_variants:
            rel = str(sol.relative_to(args.solutions))
            cache_k = (filename, rel)
            if cache_k in prepared_solution_cache:
                prepared.append((sol, prepared_solution_cache[cache_k]))
                continue
            try:
                sol_text = sol.read_text(encoding="utf-8", errors="ignore")
            except Exception:
                continue
            prep = prepare_with_disk_cache(sol_text, methods, f"sol|{filename}|variant={rel}")
            prepared_solution_cache[cache_k] = prep
            prepared.append((sol, prep))
        return prepared

    def compare_prepared_to_prepared(prep_a: Any, prep_b: Any) -> Dict[str, Any]:
        return engine.compare_prepared(
            prep_a, prep_b,
            threshold=threshold,
            w_header=w_header,
            w_body=w_body,
            debug=debug_flag
        )

    def compare_student_prepared_to_solutions(student_prep: Any, prepared_solutions: List[Tuple[Path, Any]]) -> Tuple[float, Optional[Path], Dict[str, Dict[str, Any]], Dict[Path, Dict[str, Any]]]:
        """
        Returns:
          best_overall_prob,
          best_overall_variant_path,
          best_per_method_map: method -> info dict (score + metadata + variant),
          last_ok_data_by_variant: variant_path -> full codesim JSON
        """
        best_overall_prob = -1.0
        best_overall_variant: Optional[Path] = None
        best_per_method: Dict[str, Dict[str, Any]] = {}
        last_ok_data_by_variant: Dict[Path, Dict[str, Any]] = {}

        for sol_path, sol_prep in prepared_solutions:
            data = compare_prepared_to_prepared(student_prep, sol_prep)
            last_ok_data_by_variant[sol_path] = data
            prob = float(data.get("probability_of_success", 0.0))

            if prob > best_overall_prob:
                best_overall_prob = prob
                best_overall_variant = sol_path

            pass_map: Dict[str, float] = data.get("pass", {}) or {}
            fail_map: Dict[str, float] = data.get("fail", {}) or {}
            a_stub = data.get("stub_a", {}) or {}
            b_stub = data.get("stub_b", {}) or {}
            a_len = data.get("body_len_a", {}) or {}
            b_len = data.get("body_len_b", {}) or {}
            headers_a = data.get("headers_a", {}) or {}
            headers_b = data.get("headers_b", {}) or {}
            thr = data.get("threshold", "")
            weights = data.get("weights", {}) or {}
            model = data.get("model", data.get("backend", "")) or data.get("backend", "")

            for m in (data.get("methods_requested") or []):
                raw_score = pass_map.get(m, fail_map.get(m, None))
                if raw_score is None:
                    continue
                prev = best_per_method.get(m)
                if prev is None or float(raw_score) > float(prev["score"]):
                    best_per_method[m] = {
                        "score": float(raw_score),
                        "a_stub": a_stub.get(m, ""),
                        "b_stub": b_stub.get(m, ""),
                        "a_len": a_len.get(m, ""),
                        "b_len": b_len.get(m, ""),
                        "hdr_a": headers_a.get(m, ""),
                        "hdr_b": headers_b.get(m, ""),
                        "threshold": thr,
                        "w_header": weights.get("header", ""),
                        "w_body": weights.get("body", ""),
                        "model": model,
                        "variant": sol_path,
                    }

        return best_overall_prob, best_overall_variant, best_per_method, last_ok_data_by_variant

    def compute_sessions_bursts_jumps_for_student_file(
        student_dir: Path,
        student_id: str,
        filename: str,
        methods: List[str],
        student_file: Path,
        prepared_solutions: List[Tuple[Path, Any]],
        release_dt: Optional[datetime],
        due_dt: Optional[datetime],
    ) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]], List[Dict[str, Any]]]:
        repo_root = find_repo_root(student_file)
        if repo_root is None:
            return [], [], []

        try:
            relpath = str(student_file.relative_to(repo_root))
        except Exception:
            return [], [], []

        max_count = args.max_commits_per_file if args.max_commits_per_file and args.max_commits_per_file > 0 else None
        commits_n2o = list_commits_touching_file(
            repo=repo_root,
            relpath=relpath,
            use_follow=(not args.git_no_follow),
            max_count=max_count,
        )
        if not commits_n2o:
            return [], [], []

        if ZoneInfo is None:
            raise SystemExit("Python zoneinfo not available; upgrade Python or install tzdata.")
        z = ZoneInfo(args.tz)

        commits_o2n = list(reversed(commits_n2o))

        touches: List[TouchCommit] = []
        for h, at_unix, subj in commits_o2n:
            dt = datetime.fromtimestamp(at_unix, tz=z)
            if args.timeline_only_within_window and release_dt:
                if dt < release_dt:
                    continue
                if due_dt and dt > due_dt:
                    continue
            added, deleted = numstat_for_file(repo_root, h, relpath)
            content = file_content_at_commit(repo_root, h, relpath)
            touches.append(TouchCommit(commit=h, dt=dt, subject=subj, lines_added=added, lines_deleted=deleted, content=content))

        if not touches:
            return [], [], []

        session_ids, work_minutes_per_session = assign_sessions_and_work_minutes(
            touches, gap_minutes=args.session_gap_min
        )

        session_commit_counts = defaultdict(int)
        for sid in session_ids:
            session_commit_counts[sid] += 1

        session_commit_index_by_i: List[int] = [0] * len(touches)
        seen_in_session = defaultdict(int)
        for i, sid in enumerate(session_ids):
            seen_in_session[sid] += 1
            session_commit_index_by_i[i] = seen_in_session[sid]

        gaps: List[Optional[float]] = [None]
        for i in range(1, len(touches)):
            g = (touches[i].dt - touches[i - 1].dt).total_seconds() / 60.0
            gaps.append(max(g, 0.0))
        commit_prep_cache: Dict[str, Any] = {}

        similarities: List[float] = []
        best_variants: List[str] = []

        for tc in touches:
            if tc.commit in commit_prep_cache:
                prep_commit = commit_prep_cache[tc.commit]
            else:
                prep_commit = prepare_with_disk_cache(
                    tc.content, methods,
                    f"commit|repo={repo_root}|relpath={relpath}|commit={tc.commit}"
                )
                commit_prep_cache[tc.commit] = prep_commit
            best_prob = -1.0
            best_var: Optional[Path] = None
            for sol_path, sol_prep in prepared_solutions:
                data = compare_prepared_to_prepared(prep_commit, sol_prep)
                prob = float(data.get("probability_of_success", 0.0))
                if prob > best_prob:
                    best_prob = prob
                    best_var = sol_path

            similarities.append(float(best_prob if best_prob >= 0 else 0.0))
            best_variants.append(str(best_var.relative_to(args.solutions)) if best_var else "")

        sim_for_calc: List[float] = []
        last = 0.0
        for s in similarities:
            if s != s:
                sim_for_calc.append(last)
            else:
                last = float(s)
                sim_for_calc.append(last)

        bursts = detect_code_bursts(
            touches,
            gap_minutes=gaps,
            z=args.burst_z,
            speed_cps=args.burst_speed_cps,
            min_lines_added=MIN_BURST_LINES,
        )

        big_jumps = detect_big_jumps(sim_for_calc, jump_threshold=args.jump_threshold)

        sess_count = (max(session_ids) + 1) if session_ids else 0
        total_work = sum(work_minutes_per_session.values())

        commit_counts_list = [session_commit_counts.get(sid, 0) for sid in range(sess_count)]
        work_minutes_list = [round(float(work_minutes_per_session.get(sid, 0.0)), 6) for sid in range(sess_count)]

        first_iso = touches[0].dt.isoformat()
        last_iso = touches[-1].dt.isoformat()

        sess_rows: List[Dict[str, Any]] = []
        if want_sessions:
            sess_rows.append({
                "student": student_id,
                "file": filename,
                "repo_root": str(repo_root),
                "student_relpath": str(student_file.relative_to(student_dir)),
                "sessions_count": sess_count,
                "session_commit_counts": json.dumps(commit_counts_list),
                "session_work_minutes": json.dumps(work_minutes_list),
                "total_work_minutes": round(total_work, 3),
                "first_commit_time_iso": first_iso,
                "last_commit_time_iso": last_iso,
            })

        b_rows: List[Dict[str, Any]] = []
        j_rows: List[Dict[str, Any]] = []

        prev_sim: Optional[float] = None
        for i, tc in enumerate(touches):
            sid = session_ids[i]
            dn = day_number(tc.dt, release_dt) if release_dt else ""

            sess_commit_count = session_commit_counts.get(sid, 0)
            sess_commit_index = session_commit_index_by_i[i]

            sim = sim_for_calc[i] if sim_for_calc else 0.0
            delta_val: Optional[float] = (sim - prev_sim) if prev_sim is not None else None

            if want_jumps and i >= 1 and big_jumps[i] and delta_val is not None and delta_val >= float(args.jump_threshold):
                j_rows.append({
                    "student": student_id,
                    "file": filename,
                    "repo_root": str(repo_root),
                    "student_relpath": relpath,
                    "commit_hash": tc.commit,
                    "commit_time_iso": tc.dt.isoformat(),
                    "commit_subject": tc.subject,
                    "day_number": dn,
                    "session_id": sid,
                    "session_commit_count": sess_commit_count,
                    "session_commit_index": sess_commit_index,
                    "from_similarity": round(prev_sim, 6) if prev_sim is not None else "start",
                    "to_similarity": round(sim, 6),
                    "delta_similarity": round(delta_val, 6),
                    "best_solution_variant": best_variants[i] if best_variants else "",
                })

            if want_bursts and bursts[i] and tc.lines_added >= MIN_BURST_LINES and (delta_val is not None) and (delta_val >= float(args.jump_threshold)):
                g = gaps[i] if gaps[i] is not None else ""
                cps = ""
                if gaps[i] is not None and gaps[i] > 0:
                    chars_per_line_avg = 50.0
                    cps = round((tc.lines_added * chars_per_line_avg) / (gaps[i] * 60.0), 6)

                b_rows.append({
                    "student": student_id,
                    "file": filename,
                    "repo_root": str(repo_root),
                    "student_relpath": relpath,
                    "commit_hash": tc.commit,
                    "commit_time_iso": tc.dt.isoformat(),
                    "commit_subject": tc.subject,
                    "day_number": dn,
                    "session_id": sid,
                    "session_commit_count": sess_commit_count,
                    "session_commit_index": sess_commit_index,
                    "gap_minutes": round(g, 6) if isinstance(g, float) else g,
                    "lines_added": tc.lines_added,
                    "lines_deleted": tc.lines_deleted,
                    "chars_per_second_est": cps,
                    "similarity_start": round(prev_sim, 6) if prev_sim is not None else "start",
                    "similarity_overall": round(sim, 6),
                    "delta_similarity": round(delta_val, 6) if delta_val is not None else "",
                    "best_solution_variant": best_variants[i] if best_variants else "",
                })

            prev_sim = sim

        return sess_rows, b_rows, j_rows

    def run_one(job):
        student_dir, filename, methods = job
        student_id = student_dir.name
        rows: List[Dict[str, Any]] = []

        student_file = find_target_file(student_dir, filename, args.max_depth)
        if student_file is None:
            for m in methods:
                rows.append({
                    "student": student_id, "file": filename, "method": m,
                    "score": "", "score_percent": "", "status": "missing_student_file",
                    "a_stub": "", "b_stub": "", "a_body_len": "", "b_body_len": "",
                    "header_match_score": "", "student_relpath": "",
                    "codesim_overall_percent": "", "codesim_threshold": "",
                    "codesim_weights_header": "", "codesim_weights_body": "",
                    "model_or_backend": "", "best_solution_variant": ""
                })
            return rows, None, "missing_student_file", "", None, ([], [], [])

        solution_variants = enumerate_solution_variants(args.solutions, filename)
        if not solution_variants:
            for m in methods:
                rows.append({
                    "student": student_id, "file": filename, "method": m,
                    "score": "", "score_percent": "", "status": "missing_solution_file",
                    "a_stub": "", "b_stub": "", "a_body_len": "", "b_body_len": "",
                    "header_match_score": "", "student_relpath": str(student_file.relative_to(student_dir)),
                    "codesim_overall_percent": "", "codesim_threshold": "",
                    "codesim_weights_header": "", "codesim_weights_body": "",
                    "model_or_backend": "", "best_solution_variant": ""
                })
            return rows, None, "missing_solution_file", "", None, ([], [], [])
        prepared_solutions = prepare_solution_variants(filename, solution_variants, methods)
        if not prepared_solutions:
            for m in methods:
                rows.append({
                    "student": student_id, "file": filename, "method": m,
                    "score": "", "score_percent": "", "status": "missing_solution_file",
                    "a_stub": "", "b_stub": "", "a_body_len": "", "b_body_len": "",
                    "header_match_score": "", "student_relpath": str(student_file.relative_to(student_dir)),
                    "codesim_overall_percent": "", "codesim_threshold": "",
                    "codesim_weights_header": "", "codesim_weights_body": "",
                    "model_or_backend": "", "best_solution_variant": ""
                })
            return rows, None, "missing_solution_file", "", None, ([], [], [])
        try:
            stu_text = student_file.read_text(encoding="utf-8", errors="ignore")
        except Exception:
            stu_text = ""
        mtime = str(int(student_file.stat().st_mtime))
        student_prep = prepare_with_disk_cache(
            stu_text, methods,
            f"stu|{student_id}|{filename}|path={student_file}|mtime={mtime}"
        )

        best_overall_prob, best_overall_variant, best_per_method, last_ok_data_by_variant = \
            compare_student_prepared_to_solutions(student_prep, prepared_solutions)

        if not best_per_method and best_overall_prob < 0:
            for m in methods:
                rows.append({
                    "student": student_id, "file": filename, "method": m,
                    "score": "", "score_percent": "", "status": "comparison_failed_all_variants",
                    "a_stub": "", "b_stub": "", "a_body_len": "", "b_body_len": "",
                    "header_match_score": "", "student_relpath": str(student_file.relative_to(student_dir)),
                    "codesim_overall_percent": "", "codesim_threshold": "",
                    "codesim_weights_header": "", "codesim_weights_body": "",
                    "model_or_backend": "", "best_solution_variant": ""
                })
            return rows, None, "comparison_failed", "", None, ([], [], [])

        for m in methods:
            best = best_per_method.get(m)
            if best is None:
                rows.append({
                    "student": student_id, "file": filename, "method": m,
                    "score": "", "score_percent": "", "status": "method_not_found_or_stub",
                    "a_stub": "", "b_stub": "", "a_body_len": "", "b_body_len": "",
                    "header_match_score": "", "student_relpath": str(student_file.relative_to(student_dir)),
                    "codesim_overall_percent": round(float(best_overall_prob), 3) if best_overall_prob >= 0 else "",
                    "codesim_threshold": "", "codesim_weights_header": "", "codesim_weights_body": "",
                    "model_or_backend": "", "best_solution_variant": ""
                })
                continue

            score = float(best["score"])
            score_percent = round(score * 100.0, 3)
            hdr_score = header_score(best["hdr_a"], best["hdr_b"])

            rows.append({
                "student": student_id, "file": filename, "method": m,
                "score": score, "score_percent": score_percent, "status": "ok",
                "a_stub": best["a_stub"], "b_stub": best["b_stub"],
                "a_body_len": best["a_len"], "b_body_len": best["b_len"],
                "header_match_score": hdr_score,
                "student_relpath": str(student_file.relative_to(student_dir)),
                "codesim_overall_percent": round(float(best_overall_prob), 3) if best_overall_prob >= 0 else "",
                "codesim_threshold": best["threshold"],
                "codesim_weights_header": best["w_header"],
                "codesim_weights_body": best["w_body"],
                "model_or_backend": best["model"],
                "best_solution_variant": str(best["variant"].relative_to(args.solutions)),
            })

        sess_pack = ([], [], [])
        if want_sessions or want_bursts or want_jumps:
            sess_pack = compute_sessions_bursts_jumps_for_student_file(
                student_dir=student_dir,
                student_id=student_id,
                filename=filename,
                methods=methods,
                student_file=student_file,
                prepared_solutions=prepared_solutions,
                release_dt=release_dt,
                due_dt=due_dt,
            )

        best_data = last_ok_data_by_variant.get(best_overall_variant, None) if best_overall_variant else None
        return rows, float(best_overall_prob if best_overall_prob >= 0 else 0.0), "ok", "", best_data, sess_pack

    jobs = []
    for student_dir in students:
        for filename, methods in plan.items():
            jobs.append((student_dir, filename, methods))

    results_rows: List[Dict[str, Any]] = []
    if _HAS_TQDM:
        pbar = tqdm(total=len(jobs), desc="Comparing", unit="file")

    with ThreadPoolExecutor(max_workers=args.workers) as ex:
        futs = {ex.submit(run_one, job): job for job in jobs}
        for fut in as_completed(futs):
            rows_chunk, overall, status, _stderr, data, sess_pack = fut.result()
            results_rows.extend(rows_chunk)

            if status == "ok" and overall is not None:
                student = rows_chunk[0]["student"] if rows_chunk else "?"
                totals[student] += overall
                counts[student] += 1

            if args.audit_json_dir and status == "ok" and data:
                student = rows_chunk[0]["student"] if rows_chunk else "?"
                filename = rows_chunk[0]["file"] if rows_chunk else "unknown.cpp"
                out_dir = args.audit_json_dir / student
                out_dir.mkdir(parents=True, exist_ok=True)
                (out_dir / f"{filename}.json").write_text(json.dumps(data, indent=2), encoding="utf-8")

            sess_rows, b_rows, j_rows = sess_pack
            sessions_rows.extend(sess_rows)
            bursts_rows.extend(b_rows)
            jumps_rows.extend(j_rows)

            if _HAS_TQDM:
                pbar.update(1)

    if _HAS_TQDM:
        pbar.close()

    if args.only_below_threshold:
        user_thr = args.score_threshold
        filtered = []
        for r in results_rows:
            if r.get("status") != "ok":
                filtered.append(r)
                continue
            try:
                if user_thr is not None:
                    sc = r.get("score", None)
                    keep = (sc is not None and sc != "" and float(sc) < float(user_thr))
                else:
                    thr = float(r.get("codesim_threshold", threshold))
                    sc = r.get("score", None)
                    keep = (sc is not None and sc != "" and float(sc) < thr)
            except Exception:
                keep = True
            if keep:
                filtered.append(r)
        results_rows = filtered

    write_csv(args.out, results_rows, fields)

    avg_out = args.averages_out or args.out.with_name(args.out.stem + "_averages.csv")
    avg_rows = []
    for student, total in totals.items():
        n = counts.get(student, 0)
        avg = round(total / n, 3) if n else ""
        avg_rows.append({
            "student": student,
            "file": "(ALL FILES OVERALL PROBABILITY AVERAGE)",
            "similarity_percent": avg,
            "status": f"averaged_over_{n}_files"
        })
    write_csv(avg_out, avg_rows, ["student", "file", "similarity_percent", "status"])

    if want_sessions:
        def _k(r): return (r.get("student", ""), r.get("file", ""))
        write_csv(args.sessions_csv, sorted(sessions_rows, key=_k), sessions_fields)

    if want_bursts:
        def _k(r): return (r.get("student", ""), r.get("file", ""), r.get("commit_time_iso", ""))
        write_csv(args.bursts_csv, sorted(bursts_rows, key=_k), bursts_fields)

    if want_jumps:
        def _k(r): return (r.get("student", ""), r.get("file", ""), r.get("commit_time_iso", ""))
        write_csv(args.jumps_csv, sorted(jumps_rows, key=_k), jumps_fields)

    print(f"Wrote {len(results_rows)} per-method rows to {args.out}")
    print(f"Wrote {len(avg_rows)} per-student averages to {avg_out}")
    if want_sessions:
        print(f"Wrote {len(sessions_rows)} session summary rows to {args.sessions_csv}")
    if want_bursts:
        print(f"Wrote {len(bursts_rows)} code burst rows to {args.bursts_csv}")
    if want_jumps:
        print(f"Wrote {len(jumps_rows)} big jump rows to {args.jumps_csv}")


if __name__ == "__main__":
    main()
