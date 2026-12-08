from __future__ import annotations

import argparse
import base64
import json
import math
from pathlib import Path
import sys
import time
from typing import Any
import urllib.error
import urllib.parse
import urllib.request

CONTRIB_DIR = Path(__file__).resolve().parent
if str(CONTRIB_DIR) not in sys.path:
    sys.path.insert(0, str(CONTRIB_DIR))

import server  # noqa: E402

IMAGE_EXTENSIONS = {".png", ".jpg", ".jpeg", ".webp", ".gif"}


def load_texts(path: Path, limit: int) -> list[str]:
    texts: list[str] = []
    with path.open("r", encoding="utf-8") as fh:
        for line in fh:
            stripped = line.strip()
            if not stripped:
                continue
            row = json.loads(stripped)
            if not isinstance(row, dict) or not isinstance(row.get("text"), str):
                raise ValueError(f"each JSONL line in {path} must be an object with a string 'text'")
            texts.append(row["text"])
            if len(texts) >= limit:
                break
    return texts


def list_images(directory: Path) -> list[Path]:
    if not directory.is_dir():
        raise ValueError(f"images directory not found: {directory}")
    return sorted(
        p for p in directory.iterdir() if p.is_file() and p.suffix.lower() in IMAGE_EXTENSIONS
    )


def _http_json(method: str, url: str, payload: dict[str, Any] | None = None) -> dict[str, Any]:
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    headers = {"Content-Type": "application/json"} if data is not None else {}
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    host = urllib.parse.urlsplit(url).hostname or ""
    opener = (
        urllib.request.build_opener(urllib.request.ProxyHandler({}))
        if server.is_loopback_host(host)
        else urllib.request.build_opener()
    )
    with opener.open(req, timeout=600) as resp:
        return json.loads(resp.read().decode("utf-8"))


def _fetch_health(embed_url: str) -> dict[str, Any] | None:
    parts = urllib.parse.urlsplit(embed_url)
    health_url = urllib.parse.urlunsplit((parts.scheme, parts.netloc, "/health", "", ""))
    try:
        return _http_json("GET", health_url)
    except Exception:
        return None


def _count_tokens_with_embedder(embedder: Any, texts: list[str]) -> int | None:
    tokenizer = None
    processor = getattr(embedder, "processor", None)
    if processor is not None:
        tokenizer = getattr(processor, "tokenizer", None)
    if tokenizer is None:
        tokenizer = getattr(embedder, "tokenizer", None)
    if tokenizer is None:
        return None
    total = 0
    for start in range(0, len(texts), 128):
        batch = texts[start : start + 128]
        encoded = tokenizer(batch, add_special_tokens=True, truncation=False)
        input_ids = encoded.get("input_ids", [])
        total += sum(len(seq) for seq in input_ids)
    return total


def _sync_device(device: str) -> None:
    if device == "mps":
        import torch

        if hasattr(torch, "mps") and hasattr(torch.mps, "synchronize"):
            torch.mps.synchronize()
    elif device == "cuda":
        import torch

        torch.cuda.synchronize()


def _reset_peak_memory(device: str) -> None:
    if device == "cuda":
        import torch

        torch.cuda.reset_peak_memory_stats()


def _peak_memory_gb(device: str) -> float | None:
    if device == "mps":
        import torch

        if hasattr(torch, "mps") and hasattr(torch.mps, "driver_allocated_memory"):
            return round(torch.mps.driver_allocated_memory() / (1024**3), 4)
    elif device == "cuda":
        import torch

        return round(torch.cuda.max_memory_allocated() / (1024**3), 4)
    return None


def _truncate_and_norm_rows(vecs: list[list[float]], dim: int) -> list[list[float]]:
    out: list[list[float]] = []
    for vec in vecs:
        sub = vec[:dim]
        norm = math.sqrt(sum(v * v for v in sub))
        out.append([v / norm for v in sub] if norm > 0.0 else [0.0 for _ in sub])
    return out


def _top_k_indices(queries: list[list[float]], corpus: list[list[float]], k: int) -> list[set[int]]:
    if "torch" in sys.modules:
        import torch

        q_t = torch.tensor(queries, dtype=torch.float32)
        c_t = torch.tensor(corpus, dtype=torch.float32)
        sims = q_t @ c_t.T
        _, idx = torch.topk(sims, k=k, dim=1)
        return [set(row.tolist()) for row in idx]

    results: list[set[int]] = []
    for q in queries:
        scored = sorted(
            ((sum(a * b for a, b in zip(q, c)), i) for i, c in enumerate(corpus)),
            key=lambda pair: (-pair[0], pair[1]),
        )
        results.append({idx for _, idx in scored[:k]})
    return results


def compute_compare_dims(vecs: list[list[float]], compare_dims: list[int]) -> dict[str, Any]:
    if len(vecs) < 4:
        raise ValueError("need at least 4 text embeddings for --compare-dims")
    full_dim = len(vecs[0])
    for d in compare_dims:
        if d < 1 or d > full_dim:
            raise ValueError(f"--compare-dims value {d} must be between 1 and {full_dim}")

    split_at = 200 if len(vecs) > 200 else len(vecs) // 2
    queries_full = vecs[:split_at]
    corpus_full = vecs[split_at:]
    k = min(10, len(corpus_full))

    ref_queries = _truncate_and_norm_rows(queries_full, full_dim)
    ref_corpus = _truncate_and_norm_rows(corpus_full, full_dim)
    ref_top_k = _top_k_indices(ref_queries, ref_corpus, k)

    overlaps: dict[str, float] = {}
    for d in compare_dims:
        d_queries = _truncate_and_norm_rows(queries_full, d)
        d_corpus = _truncate_and_norm_rows(corpus_full, d)
        d_top_k = _top_k_indices(d_queries, d_corpus, k)
        mean_overlap = sum(len(a & b) / k for a, b in zip(ref_top_k, d_top_k)) / len(ref_top_k)
        overlaps[str(d)] = round(mean_overlap, 6)

    return {
        "reference_dims": full_dim,
        "n_queries": len(queries_full),
        "n_corpus": len(corpus_full),
        "k": k,
        "mean_top10_overlap": overlaps,
    }


def _parse_compare_dims(raw: str | None) -> list[int] | None:
    if not raw:
        return None
    dims: list[int] = []
    for part in raw.split(","):
        stripped = part.strip()
        if not stripped:
            continue
        val = int(stripped)
        if val < 1:
            raise ValueError("--compare-dims values must be positive integers")
        dims.append(val)
    return dims or None


def run_url_benchmark(
    args: argparse.Namespace,
    texts: list[str],
    image_paths: list[Path],
    compare_dims: list[int] | None,
) -> dict[str, Any]:
    health = _fetch_health(args.url)
    model_name = (health or {}).get("embedModel") or args.model
    device = (health or {}).get("device") or "remote"
    dtype = (health or {}).get("dtype") or "unknown"

    batch_size = min(args.batch, server.MAX_INPUT_ITEMS)
    req_dims = None if compare_dims else args.dimensions

    text_vecs: list[list[float]] = []
    start = time.perf_counter()
    for i in range(0, len(texts), batch_size):
        payload: dict[str, Any] = {"model": model_name, "input": texts[i : i + batch_size]}
        if req_dims is not None:
            payload["dimensions"] = req_dims
        resp = _http_json("POST", args.url, payload)
        text_vecs.extend(resp["embeddings"])
    text_seconds = time.perf_counter() - start if texts else 0.0

    img_dims: int | None = len(text_vecs[0]) if text_vecs else None
    img_seconds: float | None = None
    if image_paths:
        img_start = time.perf_counter()
        for i in range(0, len(image_paths), batch_size):
            batch_items = [
                {"image": base64.b64encode(p.read_bytes()).decode("ascii")}
                for p in image_paths[i : i + batch_size]
            ]
            payload = {"model": model_name, "input": batch_items}
            if req_dims is not None:
                payload["dimensions"] = req_dims
            resp = _http_json("POST", args.url, payload)
            if img_dims is None and resp.get("embeddings"):
                img_dims = len(resp["embeddings"][0])
        img_seconds = time.perf_counter() - img_start

    result: dict[str, Any] = {
        "device": device,
        "dtype": dtype,
        "model": model_name,
        "n_texts": len(texts),
        "total_tokens": None,
        "seconds": round(text_seconds, 4),
        "texts_per_s": round(len(texts) / text_seconds, 2) if text_seconds > 0 else None,
        "tokens_per_s": None,
        "n_images": len(image_paths),
        "seconds_per_image": (
            round(img_seconds / len(image_paths), 4)
            if img_seconds is not None and image_paths
            else None
        ),
        "peak_memory_gb": None,
        "dims": img_dims,
    }
    if compare_dims and text_vecs:
        result["compare_dims"] = compute_compare_dims(text_vecs, compare_dims)
    return result


def run_inprocess_benchmark(
    args: argparse.Namespace,
    texts: list[str],
    image_paths: list[Path],
    compare_dims: list[int] | None,
) -> dict[str, Any]:
    config = server.ServerConfig(
        embed_model=args.model,
        rerank_model=None,
        device=args.device,
        dtype=args.dtype,
        max_batch=args.batch,
        max_length=args.max_length,
        fake=False,
    )
    runtime = server.ModelRuntime(config)
    embedder = runtime._ensure_embedder()
    device = runtime.device_name
    dtype = runtime.dtype_name

    total_tokens = _count_tokens_with_embedder(embedder, texts) if texts else 0

    req_dims = None if compare_dims else args.dimensions
    text_items = [server.NormalizedItem(text=t) for t in texts]
    _sync_device(device)
    _reset_peak_memory(device)

    start = time.perf_counter()
    text_vecs = runtime.embed(text_items, dimensions=req_dims) if text_items else []
    _sync_device(device)
    text_seconds = time.perf_counter() - start if text_items else 0.0

    img_dims: int | None = len(text_vecs[0]) if text_vecs else None
    img_seconds: float | None = None
    if image_paths:
        img_items = [server.NormalizedItem(image_bytes=p.read_bytes()) for p in image_paths]
        _sync_device(device)
        img_start = time.perf_counter()
        img_vecs = runtime.embed(img_items, dimensions=req_dims)
        _sync_device(device)
        img_seconds = time.perf_counter() - img_start
        if img_dims is None and img_vecs:
            img_dims = len(img_vecs[0])

    peak_gb = _peak_memory_gb(device)

    result: dict[str, Any] = {
        "device": device,
        "dtype": dtype,
        "model": args.model,
        "n_texts": len(texts),
        "total_tokens": total_tokens,
        "seconds": round(text_seconds, 4),
        "texts_per_s": round(len(texts) / text_seconds, 2) if text_seconds > 0 else None,
        "tokens_per_s": (
            round(total_tokens / text_seconds, 2)
            if total_tokens is not None and text_seconds > 0
            else None
        ),
        "n_images": len(image_paths),
        "seconds_per_image": (
            round(img_seconds / len(image_paths), 4)
            if img_seconds is not None and image_paths
            else None
        ),
        "peak_memory_gb": peak_gb,
        "dims": img_dims,
    }
    if compare_dims and text_vecs:
        result["compare_dims"] = compute_compare_dims(text_vecs, compare_dims)
    return result


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Benchmark Qwen3-VL embeddings.")
    parser.add_argument("--texts", type=Path, help="JSONL file with one {\"text\": ...} per line")
    parser.add_argument("--images", type=Path, help="Optional directory of images to benchmark")
    parser.add_argument("--n", type=int, default=2000, help="Max texts to read (default: 2000)")
    parser.add_argument("--batch", type=int, default=16, help="Batch size (default: 16)")
    parser.add_argument("--dimensions", type=int, help="Optional Matryoshka truncation size")
    parser.add_argument("--url", help="Benchmark a running server endpoint (POST /api/embed)")
    parser.add_argument(
        "--model",
        default=server.DEFAULT_EMBED_MODEL,
        help="Embedding model repo ID or local snapshot path",
    )
    parser.add_argument(
        "--device",
        default="auto",
        choices=("auto", "mps", "cuda", "cpu"),
        help="Compute device for in-process mode",
    )
    parser.add_argument(
        "--dtype",
        default="auto",
        choices=("auto", "bfloat16", "float16", "float32"),
        help="Model dtype for in-process mode",
    )
    parser.add_argument(
        "--max-length", type=int, default=server.DEFAULT_MAX_LENGTH, help="Max sequence length"
    )
    parser.add_argument(
        "--compare-dims",
        help="Comma-separated dimensions to evaluate top-10 neighbour overlap (e.g. 4096,1024,512)",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_arg_parser()
    args = parser.parse_args(argv)

    if args.texts is None and args.images is None:
        parser.error("at least one of --texts or --images is required")
    if args.n < 1 or args.batch < 1:
        parser.error("--n and --batch must be >= 1")
    if args.dimensions is not None and (
        args.dimensions < server.MIN_DIMENSIONS or args.dimensions > server.MAX_DIMENSIONS
    ):
        parser.error("--dimensions must be between 32 and 4096")

    compare_dims = _parse_compare_dims(args.compare_dims)
    texts = load_texts(args.texts, args.n) if args.texts is not None else []
    image_paths = list_images(args.images) if args.images is not None else []

    if args.url:
        report = run_url_benchmark(args, texts, image_paths, compare_dims)
    else:
        report = run_inprocess_benchmark(args, texts, image_paths, compare_dims)

    sys.stdout.write(json.dumps(report) + "\n")
    sys.stdout.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
