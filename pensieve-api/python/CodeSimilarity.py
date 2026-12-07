"""
Compares two code files (or raw code strings) for similarity on a per-method basis using
local code embeddings (default: jinaai/jina-embeddings-v2-base-code).

For each requested method name, finds the first matching definition in each file and
  extracts:
    (1) the signature/header (up to the opening '{')
    (2) the brace-balanced body ('{ ... }')
  while avoiding matches inside block comments and inline '//' comments.
Normalizes method bodies by stripping comments and collapsing whitespace.
Detects “stub” implementations (empty bodies, TODO markers, trivial literal returns/throws,
  very tiny bodies) and forces stub-vs-anything scores to 0.0.
Embeds non-stub method bodies with Sentence-Transformers when available, and falls back to
plain Transformers mean-pooled embeddings if Sentence-Transformers load fails.
Computes cosine similarity per method; optionally mixes in a lightweight header match score
via weights.
Produces:
    * per-method pass/fail score maps (thresholded)
    * an overall “probability_of_success” aggregate (0–100)
Exposes a SimilarityEngine API for fast in-process reuse (prepare() + compare_prepared()),
  and also provides a CLI that prints results or emits a JSON report.
"""

import argparse
import json
import re
from pathlib import Path
from typing import List, Dict, Optional, Tuple, Any

import numpy as np
from sklearn.metrics.pairwise import cosine_similarity

LOCAL_MODEL = "jinaai/jina-embeddings-v2-base-code"


def _load_code(source: str) -> str:
    if not isinstance(source, str):
        return str(source)

    # If it clearly looks like raw code, do not treat it as a path.
    if "\n" in source or "\r" in source or "#include" in source or "{" in source or ";" in source:
        return source

    try:
        p = Path(source)
        if p.exists() and p.is_file():
            return p.read_text(encoding="utf-8", errors="ignore")
    except OSError:
        # Covers "File name too long" and similar path-related failures.
        return source

    return source

def extract_header_and_body(code: str, method: str) -> Tuple[str, str]:
    def _strip_block_comments_preserve_newlines(s: str) -> str:
        def repl(m: re.Match) -> str:
            txt = m.group(0)
            return "".join("\n" if ch == "\n" else " " for ch in txt)

        return re.sub(r"/\*.*?\*/", repl, s, flags=re.S)

    searchable = _strip_block_comments_preserve_newlines(code)
    token_re = re.compile(rf"(?<!\w){re.escape(method)}(?!\w)")

    for m in token_re.finditer(searchable):
        start = m.start()

        line_start = searchable.rfind("\n", 0, start) + 1
        line_end = searchable.find("\n", start)
        if line_end == -1:
            line_end = len(searchable)
        line = searchable[line_start:line_end]

        slash = line.find("//")
        if slash != -1 and (start - line_start) > slash:
            continue

        paren_idx = searchable.find("(", start)
        if paren_idx == -1:
            continue

        brace_idx = searchable.find("{", paren_idx)
        if brace_idx == -1:
            continue

        orig_line_start = code.rfind("\n", 0, brace_idx) + 1
        header_line = code[orig_line_start:brace_idx].rstrip()

        depth = 0
        body_chars: List[str] = []
        i = brace_idx

        while i < len(code):
            ch = code[i]
            body_chars.append(ch)

            if ch == "{":
                depth += 1
            elif ch == "}":
                depth -= 1
                if depth == 0:
                    return (header_line, "".join(body_chars))

            i += 1

        return ("", "")

    return ("", "")


def MethodsSplitDictHeaderBody(code: str, list_methods: List[str]) -> Dict[str, Tuple[str, str]]:
    return {m: extract_header_and_body(code, m) for m in list_methods}


def strip_comments_ws(src: str) -> str:
    src = re.sub(r"/\*.*?\*/", " ", src, flags=re.S)
    src = re.sub(r"//.*", " ", src)
    src = re.sub(r"\s+", " ", src).strip()
    return src


def is_stub(body_with_braces: str) -> bool:
    if not body_with_braces:
        return True

    no_block = re.sub(r"/\*.*?\*/", "", body_with_braces, flags=re.S)
    no_line = re.sub(r"//.*", "", no_block)
    compact = re.sub(r"\s+", " ", no_line).strip()

    if re.fullmatch(r"\{\s*\}", compact):
        return True

    if re.search(r"\bTODO\b", compact, flags=re.I):
        return True

    literal = r"(?:0|1|true|false|nullptr|NULL|'[^']*'|\"[^\"]*\")"

    if re.fullmatch(rf"\{{\s*return\s+{literal}\s*;\s*\}}", compact):
        return True

    if re.fullmatch(rf"\{{\s*throw\s+{literal}\s*;\s*\}}", compact):
        return True

    core = re.sub(r"[{};]", "", compact).strip()
    if len(core) <= 5:
        return True

    return False


class LocalEmbedder:
    def __init__(self, model_name: str = LOCAL_MODEL, device: Optional[str] = None, batch_size: int = 32):
        self.batch_size = batch_size
        self.model_name = model_name
        self.backend = None

        if device is None:
            try:
                import torch
                device = "cuda" if torch.cuda.is_available() else "cpu"
            except Exception:
                device = "cpu"

        self.device = device
        self.st_model = None
        self.tokenizer = None
        self.hf_model = None
        self._torch = None

        st_error = None

        try:
            from sentence_transformers import SentenceTransformer
            try:
                self.st_model = SentenceTransformer(model_name, device=device, trust_remote_code=True)
            except TypeError:
                self.st_model = SentenceTransformer(model_name, device=device)
            self.backend = "sentence-transformers"
            return
        except ImportError:
            st_error = (
                "sentence-transformers is not installed. "
                "Falling back to plain transformers if available."
            )
        except Exception as e:
            st_error = e

        try:
            import torch
            from transformers import AutoModel, AutoTokenizer

            self._torch = torch
            self.tokenizer = AutoTokenizer.from_pretrained(model_name, trust_remote_code=True)
            self.hf_model = AutoModel.from_pretrained(model_name, trust_remote_code=True)
            self.hf_model.to(self.device)
            self.hf_model.eval()
            self.backend = "transformers"
            return
        except Exception as hf_error:
            raise SystemExit(
                f"Failed to load model '{model_name}'.\n"
                f"SentenceTransformer error: {type(st_error).__name__}: {st_error}\n"
                f"Transformers fallback error: {type(hf_error).__name__}: {hf_error}\n\n"
                f"Try one of these:\n"
                f"  python -m pip install --upgrade "
                f"'sentence-transformers>=2.7.0' 'transformers>=4.41.0' 'torch>=2.1' safetensors\n"
                f"Or pre-download locally with huggingface_hub.snapshot_download(..., local_dir='models/jina_code')\n"
                f"and use --local-model /abs/path/to/models/jina_code\n"
            ) from hf_error

    def _mean_pool(self, model_output, attention_mask):
        token_embeddings = model_output[0]
        input_mask_expanded = attention_mask.unsqueeze(-1).expand(token_embeddings.size()).float()
        return (token_embeddings * input_mask_expanded).sum(1) / input_mask_expanded.sum(1).clamp(min=1e-9)

    def embed_texts(self, texts: List[str]) -> List[np.ndarray]:
        if not texts:
            return []

        if self.backend == "sentence-transformers":
            embs = self.st_model.encode(
                texts,
                show_progress_bar=False,
                normalize_embeddings=True,
                batch_size=self.batch_size,
            )
            return [np.asarray(e, dtype=np.float32) for e in embs]

        if self.backend == "transformers":
            out: List[np.ndarray] = []
            torch = self._torch

            for i in range(0, len(texts), self.batch_size):
                batch = texts[i:i + self.batch_size]

                encoded = self.tokenizer(
                    batch,
                    padding=True,
                    truncation=True,
                    max_length=8192,
                    return_tensors="pt",
                )
                encoded = {k: v.to(self.device) for k, v in encoded.items()}

                with torch.no_grad():
                    model_output = self.hf_model(**encoded)
                    pooled = self._mean_pool(model_output, encoded["attention_mask"])
                    pooled = torch.nn.functional.normalize(pooled, p=2, dim=1)

                out.extend([x.detach().cpu().numpy().astype(np.float32) for x in pooled])

            return out

        raise RuntimeError("No embedding backend was initialized.")


def generate_embeddings_from_header_body(
    header_body_dict: Dict[str, Tuple[str, str]],
    embedder: Any,
    max_chars_per_body: Optional[int] = None,
) -> Tuple[Dict[str, np.ndarray], Dict[str, str], Dict[str, bool], Dict[str, int]]:
    methods: List[str] = []
    texts: List[str] = []
    headers: Dict[str, str] = {}
    is_stub_d: Dict[str, bool] = {}
    body_len: Dict[str, int] = {}

    for m, (hdr, body) in header_body_dict.items():
        headers[m] = hdr or ""

        if not body:
            is_stub_d[m] = True
            body_len[m] = 0
            continue

        is_stub_d[m] = is_stub(body)
        if is_stub_d[m]:
            body_len[m] = 0
            continue

        norm_body = strip_comments_ws(body)
        if max_chars_per_body and len(norm_body) > max_chars_per_body:
            norm_body = norm_body[:max_chars_per_body]

        if not norm_body:
            is_stub_d[m] = True
            body_len[m] = 0
            continue

        body_len[m] = len(norm_body)
        methods.append(m)
        texts.append(norm_body)

    vecs = embedder.embed_texts(texts) if texts else []
    body_embs = {m: v for m, v in zip(methods, vecs)}

    for m in header_body_dict.keys():
        body_len.setdefault(m, 0)

    return body_embs, headers, is_stub_d, body_len


def header_match_score(hdr_a: str, hdr_b: str) -> float:
    def parse_sig(h):
        m = re.search(r"(~?[_A-Za-z]\w*)\s*\(", h or "")
        name = m.group(1) if m else ""

        pm = re.search(r"\((.*)\)", h or "", flags=re.S)
        params = pm.group(1).strip() if pm else ""
        cnt = 0 if params == "" else len([p for p in params.split(",") if p.strip() != ""])

        return name, cnt

    n1, c1 = parse_sig(hdr_a)
    n2, c2 = parse_sig(hdr_b)

    if not n1 or not n2 or n1 != n2:
        return 0.0

    return 1.0 if c1 == c2 else 0.5


def compare_function_by_function_weighted(
    a_embs: Dict[str, np.ndarray],
    b_embs: Dict[str, np.ndarray],
    headers_a: Dict[str, str],
    headers_b: Dict[str, str],
    is_stub_a: Dict[str, bool],
    is_stub_b: Dict[str, bool],
    body_len_a: Dict[str, int],
    body_len_b: Dict[str, int],
    threshold: float = 0.6,
    w_header: float = 0.0,
    w_body: float = 1.0,
    debug: bool = False,
) -> Tuple[Dict[str, float], Dict[str, float], float]:
    common = sorted(set(headers_a.keys()) & set(headers_b.keys()))
    pass_q: Dict[str, float] = {}
    fail_q: Dict[str, float] = {}

    for m in common:
        if is_stub_a.get(m, True) or is_stub_b.get(m, True):
            score = 0.0
            if debug:
                print(
                    f"[debug] {m}: STUB short-circuit -> score=0.0000 | "
                    f"A_stub={is_stub_a.get(m, True)} B_stub={is_stub_b.get(m, True)}"
                )
            (pass_q if score >= threshold else fail_q)[m] = score
            continue

        hscore = header_match_score(headers_a[m], headers_b[m]) if w_header > 0 else 0.0
        va, vb = a_embs.get(m), b_embs.get(m)

        body_sim = 0.0 if (va is None or vb is None) else float(
            cosine_similarity(va.reshape(1, -1), vb.reshape(1, -1))[0, 0]
        )

        score = (w_header * hscore) + (w_body * body_sim)

        if debug:
            print(
                f"[debug] {m}: hscore={hscore:.3f} body_sim={body_sim:.4f} "
                f"lenA={body_len_a.get(m, 0)} lenB={body_len_b.get(m, 0)} -> score={score:.4f}"
            )

        (pass_q if score >= threshold else fail_q)[m] = score

    if not common:
        probability = 0.0
    else:
        pct_pass = len(pass_q) / len(common)
        pct_fail = 1 - pct_pass
        mean_pass = (sum(pass_q.values()) / len(pass_q)) if pass_q else 0.0
        mean_fail = (sum(fail_q.values()) / len(fail_q)) if fail_q else 0.0
        probability = (mean_pass * pct_pass + mean_fail * pct_fail) * 100.0

    return pass_q, fail_q, probability


class SimilarityEngine:
    def __init__(
        self,
        local_model: str = LOCAL_MODEL,
        device: Optional[str] = None,
        batch_size: int = 64,
        max_chars_per_body: Optional[int] = None,
    ):
        self.embedder = LocalEmbedder(model_name=local_model, device=device, batch_size=batch_size)
        self.max_chars_per_body = max_chars_per_body

    def prepare(self, code: str, methods: List[str]) -> Dict[str, Any]:
        """
        Precompute method extraction + embeddings for a file once.
        Returned object is safe to cache and reuse across comparisons.
        """
        m_map = MethodsSplitDictHeaderBody(code, methods)
        embs, hdrs, stubs, lens = generate_embeddings_from_header_body(
            m_map,
            self.embedder,
            self.max_chars_per_body,
        )
        return {
            "methods_requested": methods,
            "methods_found": [m for m, (h, b) in m_map.items() if h or b],
            "headers": hdrs,
            "stub": stubs,
            "body_len": lens,
            "embs": embs,
        }

    def compare_prepared(
        self,
        prepared_a: Dict[str, Any],
        prepared_b: Dict[str, Any],
        threshold: float = 0.6,
        w_header: float = 0.0,
        w_body: float = 1.0,
        debug: bool = False,
    ) -> Dict[str, Any]:
        """
        Compare two prepared blobs (from prepare()).
        """
        pass_q, fail_q, prob = compare_function_by_function_weighted(
            a_embs=prepared_a.get("embs", {}),
            b_embs=prepared_b.get("embs", {}),
            headers_a=prepared_a.get("headers", {}),
            headers_b=prepared_b.get("headers", {}),
            is_stub_a=prepared_a.get("stub", {}),
            is_stub_b=prepared_b.get("stub", {}),
            body_len_a=prepared_a.get("body_len", {}),
            body_len_b=prepared_b.get("body_len", {}),
            threshold=threshold,
            w_header=w_header,
            w_body=w_body,
            debug=debug,
        )

        methods = prepared_a.get("methods_requested") or prepared_b.get("methods_requested") or []

        return {
            "methods_requested": methods,
            "methods_found_in_a": prepared_a.get("methods_found", []),
            "methods_found_in_b": prepared_b.get("methods_found", []),
            "headers_a": prepared_a.get("headers", {}),
            "headers_b": prepared_b.get("headers", {}),
            "stub_a": prepared_a.get("stub", {}),
            "stub_b": prepared_b.get("stub", {}),
            "body_len_a": prepared_a.get("body_len", {}),
            "body_len_b": prepared_b.get("body_len", {}),
            "pass": pass_q,
            "fail": fail_q,
            "probability_of_success": prob,
            "threshold": threshold,
            "weights": {"header": w_header, "body": w_body},
            "backend": self.embedder.backend,
            "model": self.embedder.model_name,
        }

    def compare(
        self,
        code_a: str,
        code_b: str,
        methods: List[str],
        threshold: float = 0.6,
        w_header: float = 0.0,
        w_body: float = 1.0,
        debug: bool = False,
    ) -> Dict[str, Any]:
        """
        Backwards-compatible convenience wrapper.
        """
        pa = self.prepare(code_a, methods)
        pb = self.prepare(code_b, methods)
        return self.compare_prepared(
            pa,
            pb,
            threshold=threshold,
            w_header=w_header,
            w_body=w_body,
            debug=debug,
        )


def main():
    ap = argparse.ArgumentParser(
        description=(
            "Embed & compare methods using local Jina code embeddings. "
            "Header-paired, body-only, strict stub=0 scoring."
        )
    )
    ap.add_argument("--code-a", required=True)
    ap.add_argument("--code-b", required=True)
    ap.add_argument("--methods", nargs="+", required=True)
    ap.add_argument("--threshold", type=float, default=0.6)
    ap.add_argument("--w-header", type=float, default=0.0)
    ap.add_argument("--w-body", type=float, default=1.0)
    ap.add_argument("--debug", action="store_true")
    ap.add_argument("--json", action="store_true")
    ap.add_argument("--local-model", type=str, default=LOCAL_MODEL)
    ap.add_argument("--device", type=str, default=None)
    ap.add_argument("--batch-size", type=int, default=32)
    ap.add_argument(
        "--max-chars-per-body",
        type=int,
        default=None,
        help="Truncate normalized body before embedding.",
    )
    args = ap.parse_args()

    embedder = LocalEmbedder(
        model_name=args.local_model,
        device=args.device,
        batch_size=args.batch_size,
    )

    code_a = _load_code(args.code_a)
    code_b = _load_code(args.code_b)

    a_map = MethodsSplitDictHeaderBody(code_a, args.methods)
    b_map = MethodsSplitDictHeaderBody(code_b, args.methods)

    a_emb, a_hdr, a_stub, a_len = generate_embeddings_from_header_body(
        a_map,
        embedder,
        args.max_chars_per_body,
    )
    b_emb, b_hdr, b_stub, b_len = generate_embeddings_from_header_body(
        b_map,
        embedder,
        args.max_chars_per_body,
    )

    pass_q, fail_q, prob = compare_function_by_function_weighted(
        a_embs=a_emb,
        b_embs=b_emb,
        headers_a=a_hdr,
        headers_b=b_hdr,
        is_stub_a=a_stub,
        is_stub_b=b_stub,
        body_len_a=a_len,
        body_len_b=b_len,
        threshold=args.threshold,
        w_header=args.w_header,
        w_body=args.w_body,
        debug=args.debug,
    )

    if args.json:
        out = {
            "methods_requested": args.methods,
            "methods_found_in_a": [m for m, (h, b) in a_map.items() if h or b],
            "methods_found_in_b": [m for m, (h, b) in b_map.items() if h or b],
            "headers_a": a_hdr,
            "headers_b": b_hdr,
            "stub_a": a_stub,
            "stub_b": b_stub,
            "body_len_a": a_len,
            "body_len_b": b_len,
            "pass": pass_q,
            "fail": fail_q,
            "probability_of_success": prob,
            "threshold": args.threshold,
            "weights": {"header": args.w_header, "body": args.w_body},
            "backend": embedder.backend,
            "model": args.local_model,
        }
        print(json.dumps(out, indent=2))
    else:
        print("\n=== Methods found ===")
        print("A:", ", ".join([m for m, (h, b) in a_map.items() if h or b]) or "(none)")
        print("B:", ", ".join([m for m, (h, b) in b_map.items() if h or b]) or "(none)")

        print("\n=== Stub detection & body lengths ===")
        for m in sorted(set(a_stub.keys()) | set(b_stub.keys())):
            print(
                f"- {m}: A_stub={a_stub.get(m, True)} lenA={a_len.get(m, 0)} | "
                f"B_stub={b_stub.get(m, True)} lenB={b_len.get(m, 0)}"
            )

        print("\n=== Scores (pass) ===")
        if pass_q:
            for m, s in sorted(pass_q.items()):
                print(f"{m}: {s:.4f}")
        else:
            print("(none)")

        print("\n=== Scores (fail) ===")
        if fail_q:
            for m, s in sorted(fail_q.items()):
                print(f"{m}: {s:.4f}")
        else:
            print("(none)")

        print(f"\nOverall probability of success: {prob:.4f}")
        print(f"Threshold: {args.threshold} | Weights header={args.w_header} body={args.w_body}")
        print(f"Backend: {embedder.backend} | Model: {args.local_model}")


if __name__ == "__main__":
    main()
