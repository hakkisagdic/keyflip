#!/usr/bin/env python3
"""Offline conversion of BAAI/bge-m3 to a Core ML ML Program (fp16, CPU_AND_NE)."""

import argparse
import json
import math
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

# Enforce strictly offline loading from the local Hugging Face cache before importing transformers.
os.environ["HF_HUB_OFFLINE"] = "1"
os.environ["TRANSFORMERS_OFFLINE"] = "1"

SAME_SPACE_MEDIAN_MIN = 0.9999
SAME_SPACE_MIN_COSINE = 0.995


def median_of(values):
    if not values:
        return 1.0
    s = sorted(values)
    mid = len(s) // 2
    if len(s) % 2 == 1:
        return s[mid]
    return (s[mid - 1] + s[mid]) / 2.0


def parse_int_list(raw):
    vals = []
    for part in str(raw).split(","):
        part = part.strip()
        if not part:
            continue
        n = int(part)
        if n <= 0:
            raise ValueError(f"Expected positive integer, got {part!r}")
        if n not in vals:
            vals.append(n)
    if not vals:
        raise ValueError("List cannot be empty")
    return sorted(vals)


def load_hf_offline(model_id):
    import torch
    from transformers import AutoModel, AutoTokenizer

    try:
        tokenizer = AutoTokenizer.from_pretrained(model_id, local_files_only=True)
        encoder = AutoModel.from_pretrained(model_id, local_files_only=True)
    except OSError as exc:
        print(
            f"error: failed to load {model_id!r} from local Hugging Face cache "
            "(HF_HUB_OFFLINE=1; downloads are disabled). "
            f"Ensure the weights and tokenizer are cached locally. ({exc})",
            file=sys.stderr,
        )
        sys.exit(1)
    encoder.eval()
    encoder.to(dtype=torch.float32)
    return tokenizer, encoder


def build_traced_wrapper(encoder, trace_batch, trace_seq):
    import torch

    class BgeM3Dense(torch.nn.Module):
        def __init__(self, inner):
            super().__init__()
            self.encoder = inner

        def forward(self, input_ids, attention_mask):
            out = self.encoder(input_ids=input_ids, attention_mask=attention_mask, return_dict=False)
            cls = out[0][:, 0, :]
            return torch.nn.functional.normalize(cls, p=2, dim=-1, eps=1e-6)

    wrapper = BgeM3Dense(encoder).eval()
    dummy_ids = torch.ones((trace_batch, trace_seq), dtype=torch.int32)
    dummy_mask = torch.ones((trace_batch, trace_seq), dtype=torch.int32)
    with torch.no_grad():
        traced = torch.jit.trace(wrapper, (dummy_ids, dummy_mask), strict=False)
    traced.eval()
    return traced


def convert_model(traced, out_path, model_id, lengths, batch_sizes, dims):
    import coremltools as ct
    import numpy as np

    fixed = len(lengths) == 1 and len(batch_sizes) == 1
    if fixed:
        shape_spec = (batch_sizes[0], lengths[0])
    else:
        shapes = [(b, l) for b in batch_sizes for l in lengths]
        default_shape = (batch_sizes[0], lengths[0])
        shape_spec = ct.EnumeratedShapes(shapes=shapes, default=default_shape)

    mlmodel = ct.convert(
        traced,
        convert_to="mlprogram",
        compute_precision=ct.precision.FLOAT16,
        compute_units=ct.ComputeUnit.CPU_AND_NE,
        # coremltools 9 requires macOS 15 for multi-input EnumeratedShapes and targets the current ANE runtime.
        minimum_deployment_target=ct.target.macOS15,
        inputs=[
            ct.TensorType(name="input_ids", shape=shape_spec, dtype=np.int32),
            ct.TensorType(name="attention_mask", shape=shape_spec, dtype=np.int32),
        ],
        outputs=[ct.TensorType(name="embedding")],
    )

    meta = {
        "model_id": model_id,
        "seq_lengths": list(lengths),
        "batch_sizes": list(batch_sizes),
        "max_seq_len": max(lengths),
        "dims": int(dims),
        "precision": "fp16",
        "compute_units": "CPU_AND_NE",
    }
    if fixed:
        meta["fixed_shape"] = [batch_sizes[0], lengths[0]]
    mlmodel.user_defined_metadata["keyflip_embed_meta"] = json.dumps(meta)
    mlmodel.save(out_path)

    loaded = ct.models.MLModel(out_path, compute_units=ct.ComputeUnit.CPU_AND_NE)
    for b in batch_sizes:
        for l in lengths:
            ids = np.ones((b, l), dtype=np.int32)
            mask = np.ones((b, l), dtype=np.int32)
            res = loaded.predict({"input_ids": ids, "attention_mask": mask})
            vec = next(iter(res.values()))
            if not np.all(np.isfinite(vec)):
                raise RuntimeError(f"Non-finite output for shape ({b}, {l}) on CPU_AND_NE")
    return loaded, meta


def is_loopback_url(url):
    host = (urllib.parse.urlparse(url).hostname or "").lower()
    return host in ("127.0.0.1", "localhost", "::1") or host.endswith(".localhost")


def post_json(url, payload, timeout=60):
    data = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=data,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    opener = (
        urllib.request.build_opener(urllib.request.ProxyHandler({}))
        if is_loopback_url(url)
        else urllib.request.build_opener()
    )
    try:
        with opener.open(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.URLError as exc:
        raise RuntimeError(f"Request to {url} failed: {exc}") from exc


def generate_realistic_texts(tokenizer, max_seq_len, count):
    seeds = [
        "Fix the race condition in the lock acquisition loop before releasing the file handle.",
        "We measured 3,344 tokens/s on CPU_AND_NE with fp16 enumerated sequence lengths.",
        "Turkish test sentence: darbogaz, calisma zamani, guvenlik ve veri butunlugu kontrolleri.",
        '{"status": "ok", "shard": "1/2", "space": "bge-m3", "dims": 1024, "retry": false}',
        "def cosine(a, b):\n    return sum(x * y for x, y in zip(a, b)) / (norm(a) * norm(b))\n",
        "Check whether the atomic rename succeeded and the old lock file was reclaimed cleanly.",
        "HTTP 503 returned while the worker paused for a hold file; retrying after backoff.",
        "SELECT id, updated_at, chunk_count FROM conversation_sources ORDER BY updated_at ASC LIMIT 32;",
    ]
    texts = []
    for i in range(count):
        base = seeds[i % len(seeds)]
        target_repeats = 1 + (i % 12)
        candidate = f"sample-{i}: " + " ".join([base] * target_repeats)
        ids = tokenizer.encode(candidate, add_special_tokens=True, truncation=False)
        while len(ids) > max_seq_len and len(candidate) > 32:
            # Trim characters proportionally until the tokenized input fits max_seq_len cleanly.
            ratio = max(0.2, (max_seq_len - 4) / max(1, len(ids)))
            candidate = candidate[: max(16, int(len(candidate) * ratio))]
            ids = tokenizer.encode(candidate, add_special_tokens=True, truncation=False)
        if len(ids) > max_seq_len:
            ids = ids[:max_seq_len]
            candidate = tokenizer.decode(ids, skip_special_tokens=True)
        texts.append(candidate)
    return texts


def cosine_sim(a, b):
    dot = sum(float(x) * float(y) for x, y in zip(a, b))
    na = math.sqrt(sum(float(x) * float(x) for x in a))
    nb = math.sqrt(sum(float(y) * float(y) for y in b))
    return dot / (na * nb) if na and nb else 0.0


def embed_coreml(mlmodel, tokenizer, texts, seq_lengths, batch_sizes):
    import numpy as np

    pad_id = tokenizer.pad_token_id if tokenizer.pad_token_id is not None else 1
    tokenized = [tokenizer.encode(t, add_special_tokens=True, truncation=False) for t in texts]
    max_len = max(seq_lengths)
    buckets = {}
    for idx, ids in enumerate(tokenized):
        if len(ids) > max_len:
            raise ValueError(f"Text at index {idx} has {len(ids)} tokens > max_seq_len {max_len}")
        target_len = next(l for l in seq_lengths if l >= len(ids))
        buckets.setdefault(target_len, []).append((idx, ids))

    out = [None] * len(texts)
    sorted_bs = sorted(batch_sizes, reverse=True)
    total_tokens = 0
    t0 = time.perf_counter()

    for seq_len, items in buckets.items():
        pos = 0
        while pos < len(items):
            rem = len(items) - pos
            bs = next((b for b in sorted_bs if b <= rem), min(batch_sizes))
            take = min(bs, rem)
            chunk = items[pos : pos + take]
            pos += take

            ids_arr = np.full((bs, seq_len), pad_id, dtype=np.int32)
            mask_arr = np.zeros((bs, seq_len), dtype=np.int32)
            for row_i, (_, ids) in enumerate(chunk):
                n = len(ids)
                ids_arr[row_i, :n] = ids
                mask_arr[row_i, :n] = 1
                total_tokens += n

            res = mlmodel.predict({"input_ids": ids_arr, "attention_mask": mask_arr})
            vecs = next(iter(res.values()))
            for row_i, (orig_idx, _) in enumerate(chunk):
                vec = [float(x) for x in vecs[row_i]]
                if not all(math.isfinite(x) for x in vec):
                    raise RuntimeError("Non-finite embedding produced during verification")
                out[orig_idx] = vec

    elapsed = max(1e-6, time.perf_counter() - t0)
    return out, total_tokens / elapsed


def verify_against_ollama(mlmodel, tokenizer, seq_lengths, batch_sizes, verify_url, ollama_model, sample_count):
    texts = generate_realistic_texts(tokenizer, max(seq_lengths), sample_count)
    ane_vecs, tokens_per_sec = embed_coreml(mlmodel, tokenizer, texts, seq_lengths, batch_sizes)

    ref_vecs = []
    for i in range(0, len(texts), 16):
        resp = post_json(verify_url, {"model": ollama_model, "input": texts[i : i + 16]})
        embs = resp.get("embeddings")
        if not isinstance(embs, list) or len(embs) != len(texts[i : i + 16]):
            raise RuntimeError("Unexpected response shape from reference endpoint")
        ref_vecs.extend(embs)

    cosines = [cosine_sim(a, b) for a, b in zip(ane_vecs, ref_vecs)]
    mean_cos = sum(cosines) / len(cosines)
    median_cos = median_of(cosines)
    min_cos = min(cosines)
    passed = (median_cos >= SAME_SPACE_MEDIAN_MIN) and (min_cos >= SAME_SPACE_MIN_COSINE)
    return {
        "samples": len(texts),
        "seq_lengths": list(seq_lengths),
        "batch_sizes": list(batch_sizes),
        "tokens_per_sec": round(tokens_per_sec, 1),
        "median_cosine": round(median_cos, 7),
        "mean_cosine": round(mean_cos, 7),
        "min_cosine": round(min_cos, 7),
        "median_threshold": SAME_SPACE_MEDIAN_MIN,
        "min_threshold": SAME_SPACE_MIN_COSINE,
        "passed": passed,
    }


def main():
    parser = argparse.ArgumentParser(description="Convert BAAI/bge-m3 offline to Core ML ML Program (fp16, CPU_AND_NE).")
    parser.add_argument("out_path", help="Output .mlpackage directory path")
    parser.add_argument("--model", default="BAAI/bge-m3", help="Hugging Face model id in local cache")
    parser.add_argument("--lengths", default="512", help="Comma-separated compiled sequence lengths")
    parser.add_argument("--batch-sizes", default="8", help="Comma-separated compiled batch sizes")
    parser.add_argument("--probe-long", action="store_true", help="Probe 1024 and 2048 sequence lengths if ANE-safe")
    parser.add_argument("--verify-url", default="", help="Optional Ollama /api/embed URL for cosine verification")
    parser.add_argument("--ollama-model", default="bge-m3", help="Model name to send to --verify-url")
    parser.add_argument("--verify-samples", type=int, default=100, help="Number of sample texts for --verify-url")
    args = parser.parse_args()

    lengths = parse_int_list(args.lengths)
    batch_sizes = parse_int_list(args.batch_sizes)

    tokenizer, encoder = load_hf_offline(args.model)
    dims = int(getattr(encoder.config, "hidden_size", 1024))
    trace_batch = batch_sizes[0] if (len(lengths) == 1 and len(batch_sizes) == 1) else max(2, batch_sizes[0])
    traced = build_traced_wrapper(encoder, trace_batch, lengths[0])

    mlmodel, meta = convert_model(traced, args.out_path, args.model, lengths, batch_sizes, dims)
    proven_lengths = list(lengths)

    if args.probe_long:
        for candidate_len in (1024, 2048):
            if candidate_len in proven_lengths:
                continue
            trial = sorted(proven_lengths + [candidate_len])
            try:
                trial_model, trial_meta = convert_model(
                    traced, args.out_path, args.model, trial, batch_sizes, dims
                )
                if args.verify_url:
                    stats = verify_against_ollama(
                        trial_model,
                        tokenizer,
                        trial,
                        batch_sizes,
                        args.verify_url,
                        args.ollama_model,
                        min(24, args.verify_samples),
                    )
                    if not stats["passed"]:
                        raise RuntimeError(
                            f"cosine check failed (median {stats['median_cosine']} < {SAME_SPACE_MEDIAN_MIN} "
                            f"or min {stats['min_cosine']} < {SAME_SPACE_MIN_COSINE}) at seq_len {candidate_len}"
                        )
                proven_lengths = trial
                mlmodel = trial_model
                meta = trial_meta
            except Exception as exc:
                print(
                    f"probe {candidate_len} skipped ({exc}); keeping {proven_lengths}",
                    file=sys.stderr,
                )
                mlmodel, meta = convert_model(traced, args.out_path, args.model, proven_lengths, batch_sizes, dims)
                break

    summary = {"converted": args.out_path, "meta": meta}
    if args.verify_url:
        verify_stats = verify_against_ollama(
            mlmodel,
            tokenizer,
            proven_lengths,
            batch_sizes,
            args.verify_url,
            args.ollama_model,
            args.verify_samples,
        )
        summary["verify"] = verify_stats
        print(json.dumps(summary, indent=2))
        if not verify_stats["passed"]:
            print(
                f"error: cosine check failed (median {verify_stats['median_cosine']} vs {SAME_SPACE_MEDIAN_MIN}, "
                f"min {verify_stats['min_cosine']} vs {SAME_SPACE_MIN_COSINE})",
                file=sys.stderr,
            )
            sys.exit(1)
    else:
        print(json.dumps(summary, indent=2))


if __name__ == "__main__":
    main()
