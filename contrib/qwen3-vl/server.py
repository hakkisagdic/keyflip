from __future__ import annotations

import argparse
import base64
from dataclasses import dataclass, field
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import importlib.util
import inspect
import io
import ipaddress
import json
import math
import os
from pathlib import Path
import re
import signal
import socket
import socketserver
import struct
import sys
import threading
import time
from typing import Any, Callable
import urllib.parse
import zlib

DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 11435
DEFAULT_EMBED_MODEL = "Qwen/Qwen3-VL-Embedding-8B"
DEFAULT_RERANK_MODEL = "Qwen/Qwen3-VL-Reranker-8B"
DEFAULT_MAX_BATCH = 16
DEFAULT_MAX_LENGTH = 8192
MAX_BODY_BYTES = 64 * 1024 * 1024
MAX_INPUT_ITEMS = 256
MIN_DIMENSIONS = 32
MAX_DIMENSIONS = 4096
FAKE_DEFAULT_DIMS = 64
# The opening "<" of a literal model control token such as <|image_pad|>, when the whole token follows.
_CONTROL_TOKEN_OPEN = re.compile(r"<(?=\|[A-Za-z0-9_]+\|>)")


class HttpError(Exception):
    """Error carrying an HTTP status code and a safe client-facing message."""

    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.message = message


@dataclass
class ServerConfig:
    host: str = DEFAULT_HOST
    port: int = DEFAULT_PORT
    embed_model: str = DEFAULT_EMBED_MODEL
    rerank_model: str | None = DEFAULT_RERANK_MODEL
    device: str = "auto"
    dtype: str = "auto"
    max_batch: int = DEFAULT_MAX_BATCH
    max_length: int = DEFAULT_MAX_LENGTH
    allow_dirs: list[str] = field(default_factory=list)
    allow_remote: bool = False
    fake: bool = False
    max_body_bytes: int = MAX_BODY_BYTES


@dataclass(frozen=True)
class NormalizedItem:
    text: str | None = None
    image_bytes: bytes | None = None


def is_loopback_host(host: str) -> bool:
    cleaned = host.strip().lower()
    if cleaned.startswith("[") and cleaned.endswith("]"):
        cleaned = cleaned[1:-1]
    if cleaned == "localhost":
        return True
    try:
        return ipaddress.ip_address(cleaned).is_loopback
    except ValueError:
        return False


def is_supported_image(data: bytes) -> bool:
    if len(data) < 6:
        return False
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return True
    if data.startswith(b"\xff\xd8\xff"):
        return True
    if data.startswith(b"GIF87a") or data.startswith(b"GIF89a"):
        return True
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return True
    return False


def _validate_png_bytes(data: bytes) -> None:
    offset = 8
    seen_ihdr = False
    seen_idat = False
    seen_iend = False
    idat_head = bytearray()
    idat_total = 0
    while offset < len(data):
        if offset + 12 > len(data):
            raise HttpError(400, "invalid PNG image: truncated chunk header")
        length = struct.unpack_from("!I", data, offset)[0]
        ctype = data[offset + 4 : offset + 8]
        if any(not (65 <= b <= 90 or 97 <= b <= 122) for b in ctype):
            raise HttpError(400, "invalid PNG image: corrupt chunk type")
        if offset + 12 + length > len(data):
            raise HttpError(400, "invalid PNG image: truncated chunk data")
        chunk_data = data[offset + 8 : offset + 8 + length]
        if not seen_ihdr:
            if ctype != b"IHDR" or length != 13:
                raise HttpError(400, "invalid PNG image: invalid IHDR")
            w, h = struct.unpack_from("!II", chunk_data, 0)
            if w == 0 or h == 0:
                raise HttpError(400, "invalid PNG image: zero dimensions")
            seen_ihdr = True
        elif ctype == b"IDAT":
            seen_idat = True
            if len(idat_head) < 65536:
                take = min(len(chunk_data), 65536 - len(idat_head))
                idat_head.extend(chunk_data[:take])
            idat_total += length
        elif ctype == b"IEND":
            if length != 0:
                raise HttpError(400, "invalid PNG image: invalid IEND")
            seen_iend = True
            break
        offset += 12 + length

    if not seen_ihdr:
        raise HttpError(400, "invalid PNG image: missing IHDR")
    if not seen_iend:
        raise HttpError(400, "invalid PNG image: truncated (missing IEND)")
    if not seen_idat:
        raise HttpError(400, "invalid PNG image: missing IDAT")

    decomp = zlib.decompressobj()
    try:
        decomp.decompress(bytes(idat_head), 65536)
        if idat_total <= 65536 and not decomp.unconsumed_tail:
            decomp.flush()
            if not decomp.eof:
                raise HttpError(400, "invalid PNG image: truncated compressed data")
    except zlib.error as exc:
        raise HttpError(400, "invalid PNG image: corrupt compressed data") from exc


def validate_image_bytes(data: bytes) -> None:
    if not is_supported_image(data):
        raise HttpError(400, "unsupported image format")
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        _validate_png_bytes(data)
        return
    if data.startswith(b"\xff\xd8\xff"):
        if len(data) < 4 or b"\xff\xd9" not in data[2:]:
            raise HttpError(400, "invalid JPEG image: truncated (missing EOI)")
        return
    if data.startswith(b"GIF87a") or data.startswith(b"GIF89a"):
        if len(data) < 14:
            raise HttpError(400, "invalid GIF image: truncated or invalid header")
        w, h = struct.unpack_from("<HH", data, 6)
        if w == 0 or h == 0 or b";" not in data[13:]:
            raise HttpError(400, "invalid GIF image: truncated or invalid header")
        return
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        riff_size = struct.unpack_from("<I", data, 4)[0]
        if riff_size < 4 or len(data) < 8 + riff_size:
            raise HttpError(400, "invalid WebP image: truncated RIFF payload")
        return


def _sanitize_error_detail(exc: BaseException) -> str:
    msg = " ".join(str(exc).split()).strip()
    if not msg:
        return type(exc).__name__
    return msg[:200]


def _decode_pil_image(image_bytes: bytes) -> Any:
    from PIL import Image

    decode_errs: list[type[BaseException]] = [
        OSError,
        ValueError,
        EOFError,
        SyntaxError,
        zlib.error,
        struct.error,
    ]
    for attr in ("UnidentifiedImageError", "DecompressionBombError"):
        cls = getattr(Image, attr, None)
        if isinstance(cls, type) and issubclass(cls, BaseException):
            decode_errs.append(cls)
    try:
        with Image.open(io.BytesIO(image_bytes)) as img:
            img.load()
            return img.convert("RGB")
    except HttpError:
        raise
    except tuple(decode_errs) as exc:
        raise HttpError(400, f"cannot decode image: {_sanitize_error_detail(exc)}") from exc


def resolve_allowed_image(image_path: str, allow_dirs: list[str], max_bytes: int) -> bytes:
    if not isinstance(image_path, str) or not image_path:
        raise HttpError(400, "image_path must be a non-empty string")
    if not allow_dirs:
        raise HttpError(403, "image_path is not permitted without --allow-dir")

    real_target = os.path.realpath(image_path)
    permitted = False
    for allow_dir in allow_dirs:
        real_root = os.path.realpath(allow_dir)
        try:
            if os.path.commonpath([real_root, real_target]) == real_root and real_target != real_root:
                permitted = True
                break
        except ValueError:
            continue

    if not permitted:
        raise HttpError(403, "image_path is outside allowed directories")
    if not os.path.isfile(real_target):
        raise HttpError(400, "image_path is not a readable file")
    size = os.path.getsize(real_target)
    if size > max_bytes:
        raise HttpError(413, "image file too large")

    with open(real_target, "rb") as fh:
        data = fh.read(max_bytes + 1)
    if len(data) > max_bytes:
        raise HttpError(413, "image file too large")
    validate_image_bytes(data)
    return data


def _decode_base64_image(raw: str) -> bytes:
    if not isinstance(raw, str) or not raw:
        raise HttpError(400, "image must be a non-empty base64 string")
    payload = raw.strip()
    if payload.startswith("data:"):
        comma = payload.find(",")
        if comma == -1 or ";base64" not in payload[:comma].lower():
            raise HttpError(400, "invalid image data URI")
        payload = payload[comma + 1 :]
    try:
        data = base64.b64decode(payload, validate=True)
    except Exception as exc:
        raise HttpError(400, "invalid base64 image payload") from exc
    validate_image_bytes(data)
    return data


def neutralize_control_tokens(text: str) -> str:
    """Put a zero-width space inside each literal control token.

    The processor reads such a token in plain text as a real one (an image placeholder without an
    image raises). Only the model input changes; the caller's stored text and its hash do not.
    """
    return _CONTROL_TOKEN_OPEN.sub("<\u200b", text)


def _error_place(exc: BaseException) -> str:
    """`file:line` of the innermost frame: the bare file name, never the exception message."""
    tb = exc.__traceback__
    if tb is None:
        return "unknown"
    while tb.tb_next is not None:
        tb = tb.tb_next
    return f"{Path(tb.tb_frame.f_code.co_filename).name}:{tb.tb_lineno}"


def normalize_item(raw: Any, allow_dirs: list[str], max_bytes: int) -> NormalizedItem:
    if isinstance(raw, str):
        return NormalizedItem(text=neutralize_control_tokens(raw), image_bytes=None)
    if not isinstance(raw, dict):
        raise HttpError(400, "item must be a string or an object")

    allowed_keys = {"text", "image", "image_path"}
    unknown = set(raw.keys()) - allowed_keys
    if unknown:
        raise HttpError(400, f"unsupported item keys: {', '.join(sorted(unknown))}")

    text = raw.get("text")
    image = raw.get("image")
    image_path = raw.get("image_path")

    if text is not None and not isinstance(text, str):
        raise HttpError(400, "item text must be a string")
    if image is not None and image_path is not None:
        raise HttpError(400, "item cannot specify both image and image_path")
    if text is None and image is None and image_path is None:
        raise HttpError(400, "item must contain text, image, or image_path")

    image_bytes: bytes | None = None
    if image is not None:
        image_bytes = _decode_base64_image(image)
    elif image_path is not None:
        image_bytes = resolve_allowed_image(image_path, allow_dirs, max_bytes)

    if text is not None:
        text = neutralize_control_tokens(text)
    return NormalizedItem(text=text, image_bytes=image_bytes)


def l2_normalize(vec: list[float]) -> list[float]:
    norm = math.sqrt(sum(v * v for v in vec))
    if norm == 0.0:
        return [0.0 for _ in vec]
    return [v / norm for v in vec]


def truncate_and_normalize(vec: list[float], dimensions: int | None) -> list[float]:
    if dimensions is None:
        return l2_normalize(vec)
    if dimensions > len(vec):
        raise HttpError(400, f"dimensions ({dimensions}) exceeds model output size ({len(vec)})")
    return l2_normalize(vec[:dimensions])


def fake_embed_item(
    item: NormalizedItem, dims: int, instruction: str | None = None
) -> list[float]:
    hasher = hashlib.sha256()
    if instruction is not None:
        inst_b = instruction.encode("utf-8")
        hasher.update(b"I" + struct.pack(">I", len(inst_b)) + inst_b)
    if item.text is not None:
        text_b = item.text.encode("utf-8")
        hasher.update(b"T" + struct.pack(">I", len(text_b)) + text_b)
    if item.image_bytes is not None:
        hasher.update(b"B" + struct.pack(">I", len(item.image_bytes)) + item.image_bytes)
    seed = hasher.digest()

    values: list[float] = []
    counter = 0
    while len(values) < dims:
        block = hashlib.sha256(seed + struct.pack(">I", counter)).digest()
        counter += 1
        for offset in range(0, len(block), 4):
            if len(values) >= dims:
                break
            (u32,) = struct.unpack(">I", block[offset : offset + 4])
            # Map [0, 2^32 - 1] deterministically onto [-1.0, 1.0].
            values.append((u32 / 2147483647.5) - 1.0)
    return l2_normalize(values)


def _load_module_from_file(module_name: str, file_path: Path) -> Any:
    parent = str(file_path.parent)
    if parent not in sys.path:
        sys.path.insert(0, parent)
    spec = importlib.util.spec_from_file_location(module_name, str(file_path))
    if spec is None or spec.loader is None:
        raise RuntimeError(f"unable to load module from {file_path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _filter_init_kwargs(cls: type[Any], candidates: dict[str, Any]) -> dict[str, Any]:
    sig = inspect.signature(cls.__init__)
    params = sig.parameters
    accepts_kwargs = any(p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values())
    if accepts_kwargs:
        return {k: v for k, v in candidates.items() if v is not None}
    return {k: v for k, v in candidates.items() if k in params and v is not None}


def _move_wrapper_to_device(wrapper: Any, device: str, dtype: Any) -> None:
    """Move every nn.Module attribute on a model wrapper to device/dtype and set eval mode."""
    import torch

    seen: set[int] = set()
    candidates: list[Any] = []
    if hasattr(wrapper, "__dict__"):
        candidates.extend(vars(wrapper).values())
    for name in ("model", "score_linear"):
        val = getattr(wrapper, name, None)
        if val is not None:
            candidates.append(val)

    for val in candidates:
        if id(val) in seen:
            continue
        if isinstance(val, torch.nn.Module):
            seen.add(id(val))
            val.to(device=device, dtype=dtype)
            val.eval()

    if hasattr(wrapper, "device"):
        wrapper.device = torch.device(device)


class ModelRuntime:
    """Lazy-loading runtime for Qwen3-VL embedding and reranking, or deterministic fake mode."""

    def __init__(self, config: ServerConfig) -> None:
        self.config = config
        self._lock = threading.Lock()
        self._embedder: Any = None
        self._reranker: Any = None
        self._embed_loaded = False
        self._rerank_loaded = False
        self._resolved_device: str | None = None
        self._resolved_dtype: str | None = None

        if config.fake:
            self._resolved_device = "cpu" if config.device == "auto" else config.device
            self._resolved_dtype = "float32" if config.dtype == "auto" else config.dtype

    @property
    def device_name(self) -> str:
        return self._resolved_device or self.config.device

    @property
    def dtype_name(self) -> str:
        return self._resolved_dtype or self.config.dtype

    def health_payload(self) -> dict[str, Any]:
        return {
            "ok": True,
            "embedModel": self.config.embed_model,
            "rerankModel": self.config.rerank_model,
            "device": self.device_name,
            "dtype": self.dtype_name,
            "fake": self.config.fake,
            "loaded": {
                "embed": self._embed_loaded,
                "rerank": self._rerank_loaded,
            },
        }

    def _ensure_offline_env(self) -> None:
        os.environ.setdefault("HF_HUB_OFFLINE", "1")

    def _resolve_device_and_dtype(self) -> tuple[str, Any]:
        import torch

        device = self.config.device
        if device == "auto":
            if hasattr(torch.backends, "mps") and torch.backends.mps.is_available():
                device = "mps"
            elif torch.cuda.is_available():
                device = "cuda"
            else:
                device = "cpu"

        dtype_str = self.config.dtype
        if dtype_str == "auto":
            dtype_str = "bfloat16" if device in ("mps", "cuda") else "float32"

        dtype_map = {
            "bfloat16": torch.bfloat16,
            "float16": torch.float16,
            "float32": torch.float32,
        }
        if dtype_str not in dtype_map:
            raise ValueError(f"unsupported dtype: {dtype_str}")

        self._resolved_device = device
        self._resolved_dtype = dtype_str
        return device, dtype_map[dtype_str]

    def _resolve_snapshot(self, repo_id: str) -> Path:
        candidate = Path(repo_id)
        if candidate.is_dir():
            return candidate
        from huggingface_hub import snapshot_download

        path = snapshot_download(repo_id, local_files_only=True)
        return Path(path)

    def _ensure_embedder(self) -> Any:
        if self._embedder is not None:
            return self._embedder

        self._ensure_offline_env()
        device, torch_dtype = self._resolve_device_and_dtype()
        snapshot_dir = self._resolve_snapshot(self.config.embed_model)
        script_path = snapshot_dir / "scripts" / "qwen3_vl_embedding.py"
        if not script_path.is_file():
            raise RuntimeError(f"embedding script not found in snapshot: {script_path}")

        mod = _load_module_from_file("qwen3_vl_embedding_snapshot", script_path)
        cls = getattr(mod, "Qwen3VLEmbedder")
        kwargs = _filter_init_kwargs(
            cls,
            {
                "model_name_or_path": str(snapshot_dir),
                "max_length": self.config.max_length,
                "dtype": torch_dtype,
            },
        )
        embedder = cls(**kwargs)
        _move_wrapper_to_device(embedder, device, torch_dtype)
        self._embedder = embedder
        self._embed_loaded = True
        return embedder

    def _ensure_reranker(self) -> Any:
        if self._reranker is not None:
            return self._reranker

        assert self.config.rerank_model is not None
        self._ensure_offline_env()
        device, torch_dtype = self._resolve_device_and_dtype()
        snapshot_dir = self._resolve_snapshot(self.config.rerank_model)

        scripts_dir = snapshot_dir / "scripts"
        script_path: Path | None = None
        preferred = scripts_dir / "qwen3_vl_reranker.py"
        if preferred.is_file():
            script_path = preferred
        elif scripts_dir.is_dir():
            matches = sorted(scripts_dir.glob("*rerank*.py"))
            if matches:
                script_path = matches[0]
        if script_path is None:
            raise RuntimeError(f"reranker script not found under {scripts_dir}")

        mod = _load_module_from_file("qwen3_vl_reranker_snapshot", script_path)
        cls = getattr(mod, "Qwen3VLReranker", None)
        if cls is None:
            for _, obj in inspect.getmembers(mod, inspect.isclass):
                if callable(getattr(obj, "process", None)):
                    cls = obj
                    break
        if cls is None:
            raise RuntimeError(f"no reranker class found in {script_path}")

        kwargs = _filter_init_kwargs(
            cls,
            {
                "model_name_or_path": str(snapshot_dir),
                "max_length": self.config.max_length,
                "dtype": torch_dtype,
            },
        )
        reranker = cls(**kwargs)
        _move_wrapper_to_device(reranker, device, torch_dtype)
        self._reranker = reranker
        self._rerank_loaded = True
        return reranker

    def _to_model_dict(
        self, item: NormalizedItem, instruction: str | None = None
    ) -> dict[str, Any]:
        entry: dict[str, Any] = {}
        if item.text is not None:
            entry["text"] = item.text
        if item.image_bytes is not None:
            entry["image"] = _decode_pil_image(item.image_bytes)
        if instruction is not None:
            entry["instruction"] = instruction
        return entry

    def embed(
        self,
        items: list[NormalizedItem],
        dimensions: int | None = None,
        instruction: str | None = None,
    ) -> list[list[float]]:
        if self.config.fake:
            self._embed_loaded = True
            dims = dimensions if dimensions is not None else FAKE_DEFAULT_DIMS
            out: list[list[float]] = []
            for start in range(0, len(items), self.config.max_batch):
                batch = items[start : start + self.config.max_batch]
                for item in batch:
                    out.append(fake_embed_item(item, dims, instruction=instruction))
            return out

        import torch

        with self._lock:
            embedder = self._ensure_embedder()
            out = []
            with torch.inference_mode():
                for start in range(0, len(items), self.config.max_batch):
                    batch = items[start : start + self.config.max_batch]
                    payload = [self._to_model_dict(it, instruction=instruction) for it in batch]
                    vecs = embedder.process(payload, normalize=True)
                    if hasattr(vecs, "detach"):
                        raw_list = vecs.detach().cpu().float().tolist()
                    else:
                        raw_list = [[float(x) for x in row] for row in vecs]
                    for vec in raw_list:
                        if dimensions is not None:
                            out.append(truncate_and_normalize(vec, dimensions))
                        else:
                            out.append(vec)
            return out

    def rerank(
        self,
        query: NormalizedItem,
        documents: list[NormalizedItem],
        instruction: str | None = None,
    ) -> list[float]:
        if self.config.rerank_model is None:
            raise HttpError(404, "rerank is disabled")

        if self.config.fake:
            self._rerank_loaded = True
            q_vec = fake_embed_item(query, FAKE_DEFAULT_DIMS, instruction=instruction)
            scores: list[float] = []
            for start in range(0, len(documents), self.config.max_batch):
                batch = documents[start : start + self.config.max_batch]
                for doc in batch:
                    d_vec = fake_embed_item(doc, FAKE_DEFAULT_DIMS)
                    scores.append(sum(a * b for a, b in zip(q_vec, d_vec)))
            return scores

        import torch

        with self._lock:
            reranker = self._ensure_reranker()
            scores = []
            q_dict = self._to_model_dict(query)
            with torch.inference_mode():
                for start in range(0, len(documents), self.config.max_batch):
                    batch = documents[start : start + self.config.max_batch]
                    payload: dict[str, Any] = {
                        "query": q_dict,
                        "documents": [self._to_model_dict(doc) for doc in batch],
                    }
                    if instruction is not None:
                        payload["instruction"] = instruction
                    batch_scores = reranker.process(payload)
                    if hasattr(batch_scores, "detach"):
                        batch_scores = batch_scores.detach().cpu().float().tolist()
                    for s in batch_scores:
                        scores.append(float(s))
            return scores


def _parse_dimensions(raw: Any) -> int | None:
    if raw is None:
        return None
    if isinstance(raw, bool) or not isinstance(raw, int):
        raise HttpError(400, "dimensions must be an integer between 32 and 4096")
    if raw < MIN_DIMENSIONS or raw > MAX_DIMENSIONS:
        raise HttpError(400, "dimensions must be between 32 and 4096")
    return raw


def _parse_top_n(raw: Any) -> int | None:
    if raw is None:
        return None
    if isinstance(raw, bool) or not isinstance(raw, int) or raw < 1:
        raise HttpError(400, "top_n must be a positive integer")
    return raw


class QwenHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(
        self,
        server_address: tuple[str, int],
        handler_cls: type[BaseHTTPRequestHandler],
        config: ServerConfig,
        runtime: ModelRuntime,
        log_fn: Callable[[str], None],
    ) -> None:
        try:
            addr = ipaddress.ip_address(server_address[0].strip("[]"))
            if addr.version == 6:
                self.address_family = socket.AF_INET6
        except ValueError:
            pass
        self.config = config
        self.runtime = runtime
        self.log_fn = log_fn
        super().__init__(server_address, handler_cls)

    # HTTPServer.server_bind also looks up a host name for the address. Nothing here uses the
    # name, and the lookup can hold the start for many seconds (seen on macOS).
    def server_bind(self):
        socketserver.TCPServer.server_bind(self)
        self.server_name, self.server_port = self.server_address[:2]


class QwenRequestHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        return

    def _emit_log(self, method: str, path: str, item_count: int, status: int, start_ns: int) -> None:
        elapsed_ms = (time.monotonic_ns() - start_ns) / 1_000_000.0
        line = f"{method} {path} items={item_count} status={status} ms={elapsed_ms:.1f}"
        srv: QwenHTTPServer = self.server  # type: ignore[assignment]
        srv.log_fn(line)

    def _send_json(self, status: int, payload: dict[str, Any]) -> None:
        raw = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(raw)

    def _read_json_body(self) -> dict[str, Any]:
        srv: QwenHTTPServer = self.server  # type: ignore[assignment]
        max_bytes = srv.config.max_body_bytes

        content_len_hdr = self.headers.get("Content-Length")
        transfer_enc = (self.headers.get("Transfer-Encoding") or "").lower()

        if content_len_hdr is not None:
            try:
                content_len = int(content_len_hdr)
            except ValueError as exc:
                raise HttpError(400, "invalid Content-Length header") from exc
            if content_len < 0:
                raise HttpError(400, "invalid Content-Length header")
            if content_len > max_bytes:
                raise HttpError(413, "request body too large")
            raw = self.rfile.read(content_len)
            if len(raw) != content_len:
                raise HttpError(400, "truncated request body")
        elif "chunked" in transfer_enc:
            chunks: list[bytes] = []
            total = 0
            while True:
                line = self.rfile.readline(64)
                if not line:
                    raise HttpError(400, "truncated chunked request body")
                size_str = line.split(b";", 1)[0].strip()
                try:
                    chunk_size = int(size_str, 16)
                except ValueError as exc:
                    raise HttpError(400, "malformed chunked encoding") from exc
                if chunk_size == 0:
                    self.rfile.readline(64)
                    break
                total += chunk_size
                if total > max_bytes:
                    raise HttpError(413, "request body too large")
                chunk = self.rfile.read(chunk_size)
                if len(chunk) != chunk_size:
                    raise HttpError(400, "truncated chunked request body")
                self.rfile.read(2)  # trailing CRLF
                chunks.append(chunk)
            raw = b"".join(chunks)
        else:
            raw = self.rfile.read(max_bytes + 1)
            if len(raw) > max_bytes:
                raise HttpError(413, "request body too large")

        if not raw:
            raise HttpError(400, "empty request body")
        try:
            parsed = json.loads(raw.decode("utf-8"))
        except Exception as exc:
            raise HttpError(400, "malformed JSON request body") from exc
        if not isinstance(parsed, dict):
            raise HttpError(400, "JSON body must be an object")
        return parsed

    def do_GET(self) -> None:  # noqa: N802
        start_ns = time.monotonic_ns()
        clean_path = urllib.parse.urlsplit(self.path).path
        srv: QwenHTTPServer = self.server  # type: ignore[assignment]
        if clean_path == "/health":
            self._send_json(200, srv.runtime.health_payload())
            self._emit_log("GET", clean_path, 0, 200, start_ns)
            return
        self._send_json(404, {"error": "not found"})
        self._emit_log("GET", clean_path, 0, 404, start_ns)

    def do_POST(self) -> None:  # noqa: N802
        start_ns = time.monotonic_ns()
        clean_path = urllib.parse.urlsplit(self.path).path
        srv: QwenHTTPServer = self.server  # type: ignore[assignment]
        item_count = 0
        status = 500
        try:
            if clean_path == "/api/embed":
                body = self._read_json_body()
                raw_input = body.get("input")
                if isinstance(raw_input, str):
                    raw_items: list[Any] = [raw_input]
                elif isinstance(raw_input, list):
                    raw_items = raw_input
                else:
                    raise HttpError(400, "input must be a string or a non-empty list")

                if not raw_items:
                    raise HttpError(400, "input must not be empty")
                if len(raw_items) > MAX_INPUT_ITEMS:
                    raise HttpError(413, f"too many input items (max {MAX_INPUT_ITEMS})")

                item_count = len(raw_items)
                dimensions = _parse_dimensions(body.get("dimensions"))
                instruction = body.get("instruction")
                if instruction is not None and not isinstance(instruction, str):
                    raise HttpError(400, "instruction must be a string")
                if instruction is not None:
                    instruction = neutralize_control_tokens(instruction)

                items = [
                    normalize_item(it, srv.config.allow_dirs, srv.config.max_body_bytes)
                    for it in raw_items
                ]
                embeddings = srv.runtime.embed(
                    items, dimensions=dimensions, instruction=instruction
                )
                dims = len(embeddings[0]) if embeddings else 0
                resp_model = body.get("model") if isinstance(body.get("model"), str) else srv.config.embed_model
                status = 200
                self._send_json(
                    200,
                    {"model": resp_model, "dims": dims, "embeddings": embeddings},
                )
            elif clean_path == "/api/rerank":
                if srv.config.rerank_model is None:
                    raise HttpError(404, "rerank is disabled")
                body = self._read_json_body()
                if "query" not in body or "documents" not in body:
                    raise HttpError(400, "query and documents are required")
                raw_docs = body.get("documents")
                if not isinstance(raw_docs, list) or not raw_docs:
                    raise HttpError(400, "documents must be a non-empty list")
                if len(raw_docs) > MAX_INPUT_ITEMS:
                    raise HttpError(413, f"too many documents (max {MAX_INPUT_ITEMS})")

                item_count = len(raw_docs)
                top_n = _parse_top_n(body.get("top_n"))
                instruction = body.get("instruction")
                if instruction is not None and not isinstance(instruction, str):
                    raise HttpError(400, "instruction must be a string")
                if instruction is not None:
                    instruction = neutralize_control_tokens(instruction)

                query_item = normalize_item(
                    body["query"], srv.config.allow_dirs, srv.config.max_body_bytes
                )
                doc_items = [
                    normalize_item(doc, srv.config.allow_dirs, srv.config.max_body_bytes)
                    for doc in raw_docs
                ]
                scores = srv.runtime.rerank(query_item, doc_items, instruction=instruction)
                ranked = sorted(
                    (
                        {"index": idx, "relevance_score": score}
                        for idx, score in enumerate(scores)
                    ),
                    key=lambda row: (-row["relevance_score"], row["index"]),
                )
                if top_n is not None:
                    ranked = ranked[:top_n]
                resp_model = (
                    body.get("model") if isinstance(body.get("model"), str) else srv.config.rerank_model
                )
                status = 200
                self._send_json(200, {"model": resp_model, "results": ranked})
            else:
                raise HttpError(404, "not found")
        except HttpError as exc:
            status = exc.status
            self._send_json(status, {"error": exc.message})
        except Exception as exc:
            status = 500
            # The message may quote the input, so only the class and the place are logged.
            srv.log_fn(f"POST {clean_path} error={type(exc).__name__} at {_error_place(exc)}")
            self._send_json(500, {"error": f"internal error: {type(exc).__name__}"})
        finally:
            self._emit_log("POST", clean_path, item_count, status, start_ns)


def create_server(
    config: ServerConfig,
    log_fn: Callable[[str], None] | None = None,
) -> QwenHTTPServer:
    if not config.allow_remote and not is_loopback_host(config.host):
        raise ValueError(
            f"refusing non-loopback host {config.host!r} without --allow-remote"
        )
    runtime = ModelRuntime(config)
    sink = log_fn if log_fn is not None else (lambda line: sys.stderr.write(line + "\n"))
    return QwenHTTPServer(
        (config.host, config.port),
        QwenRequestHandler,
        config=config,
        runtime=runtime,
        log_fn=sink,
    )


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Local Qwen3-VL embedding and rerank HTTP server."
    )
    parser.add_argument("--host", default=DEFAULT_HOST, help="Bind host (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT, help="Bind port (default: 11435)")
    parser.add_argument(
        "--embed-model",
        default=DEFAULT_EMBED_MODEL,
        help="Hugging Face repo ID or local path for embedding model",
    )
    parser.add_argument(
        "--rerank-model",
        default=DEFAULT_RERANK_MODEL,
        help="Hugging Face repo ID or local path for reranker, or 'none' to disable",
    )
    parser.add_argument(
        "--device",
        default="auto",
        choices=("auto", "mps", "cuda", "cpu"),
        help="Compute device (default: auto)",
    )
    parser.add_argument(
        "--dtype",
        default="auto",
        choices=("auto", "bfloat16", "float16", "float32"),
        help="Model dtype (default: bfloat16 on mps/cuda, float32 on cpu)",
    )
    parser.add_argument(
        "--max-batch", type=int, default=DEFAULT_MAX_BATCH, help="Max items per forward batch"
    )
    parser.add_argument(
        "--max-length", type=int, default=DEFAULT_MAX_LENGTH, help="Max sequence length in tokens"
    )
    parser.add_argument(
        "--allow-dir",
        action="append",
        default=[],
        dest="allow_dirs",
        help="Directory root from which image_path may be read (repeatable)",
    )
    parser.add_argument(
        "--allow-remote",
        action="store_true",
        help="Allow binding to non-loopback interfaces",
    )
    parser.add_argument(
        "--fake",
        action="store_true",
        help="Run deterministic sha256 fake embeddings without importing torch",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_arg_parser()
    args = parser.parse_args(argv)

    if args.max_batch < 1:
        sys.stderr.write("error: --max-batch must be >= 1\n")
        return 2
    if args.max_length < 1:
        sys.stderr.write("error: --max-length must be >= 1\n")
        return 2

    if not args.allow_remote and not is_loopback_host(args.host):
        sys.stderr.write(
            f"error: refusing to bind to non-loopback host {args.host!r}; pass --allow-remote to override\n"
        )
        return 2

    rerank_model: str | None = args.rerank_model
    if isinstance(rerank_model, str) and rerank_model.strip().lower() == "none":
        rerank_model = None

    config = ServerConfig(
        host=args.host,
        port=args.port,
        embed_model=args.embed_model,
        rerank_model=rerank_model,
        device=args.device,
        dtype=args.dtype,
        max_batch=args.max_batch,
        max_length=args.max_length,
        allow_dirs=list(args.allow_dirs),
        allow_remote=bool(args.allow_remote),
        fake=bool(args.fake),
    )

    httpd = create_server(config)
    bound_host, bound_port = httpd.server_address[0], httpd.server_address[1]
    sys.stderr.write(
        f"listening on http://{bound_host}:{bound_port} "
        f"(fake={config.fake}, embed={config.embed_model}, rerank={config.rerank_model})\n"
    )
    sys.stderr.flush()

    def _stop(_signum: int, _frame: Any) -> None:
        threading.Thread(target=httpd.shutdown, daemon=True).start()

    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            signal.signal(sig, _stop)
        except ValueError:
            pass

    try:
        httpd.serve_forever()
    finally:
        httpd.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
