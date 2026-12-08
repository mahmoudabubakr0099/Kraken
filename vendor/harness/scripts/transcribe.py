#!/usr/bin/env python3
"""Transcribe a media file to text.

Two engines:

  local      openai-whisper on this machine, using the bundled ffmpeg from
             imageio-ffmpeg (there is no ffmpeg on PATH on this box). Models
             are cached in ~/.cache/whisper; `base` is already downloaded.
  freellmapi the local FreeLLMAPI gateway's /v1/audio/transcriptions, chunked
             under its 25 MB limit. Reuses the unified key from the secret store.

Usage:
  py -3 transcribe.py <media> [--engine local|freellmapi|auto] [--model base]
                             [--language en] [--out <path-without-extension>]

Writes <out>.txt (plain transcript) and <out>.json (segments + metadata).
Exit code is non-zero if no transcript was produced.
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request
import wave

CONFIG = os.environ.get("OPENCODE_CONFIG_DIR") or os.path.join(os.path.expanduser("~"), ".config", "opencode")
SECRETS = os.path.join(CONFIG, "state", "secrets", "providers.json")
BASE = os.environ.get("FREELMAPI_BASE", "http://127.0.0.1:31416").rstrip("/")


def log(msg: str) -> None:
    print(msg, file=sys.stderr, flush=True)


def ffmpeg_exe() -> str:
    # PATH first, then the real ffmpeg.exe builds on this box. The imageio
    # binary is version-named (ffmpeg-win-x86_64-…exe), which Windows PATH
    # lookup cannot find as "ffmpeg", so it is a last resort that needs a shim.
    found = shutil.which("ffmpeg")
    if found:
        return found
    import glob
    patterns = [
        os.path.expandvars(r"%LOCALAPPDATA%\Microsoft\WinGet\Packages\Gyan.FFmpeg*\**\bin\ffmpeg.exe"),
        os.path.expandvars(r"%LOCALAPPDATA%\hermes\tools\ffmpeg*\bin\ffmpeg.exe"),
        os.path.expandvars(r"%ProgramFiles%\ShareX\ffmpeg.exe"),
    ]
    for pattern in patterns:
        for hit in sorted(glob.glob(pattern, recursive=True)):
            if os.path.isfile(hit):
                return hit
    try:
        import imageio_ffmpeg
        versioned = imageio_ffmpeg.get_ffmpeg_exe()
    except Exception as exc:  # pragma: no cover - host specific
        raise SystemExit(f"no ffmpeg available: {exc}")
    if not os.path.isfile(versioned):
        raise SystemExit(f"no ffmpeg available (missing {versioned})")
    # Make a stable ffmpeg.exe name once, in the approved temp dir.
    shim_dir = os.path.join(os.environ.get("TEMP", tempfile.gettempdir()), "kraken-ffmpeg-bin")
    os.makedirs(shim_dir, exist_ok=True)
    shim = os.path.join(shim_dir, "ffmpeg.exe")
    if not os.path.isfile(shim) or os.path.getsize(shim) != os.path.getsize(versioned):
        shutil.copy2(versioned, shim)
    return shim


def ensure_ffmpeg_on_path() -> str:
    """whisper shells out to a bare `ffmpeg`, so the bundled binary's directory
    must be on PATH — not just referenced by absolute path here."""
    exe = ffmpeg_exe()
    folder = os.path.dirname(exe)
    parts = os.environ.get("PATH", "").split(os.pathsep)
    if folder and folder not in parts:
        os.environ["PATH"] = folder + os.pathsep + os.environ.get("PATH", "")
    return exe


def to_wav(src: str, dst: str, sample_rate: int = 16000) -> str:
    cmd = [ensure_ffmpeg_on_path(), "-y", "-v", "error", "-i", src, "-ac", "1", "-ar", str(sample_rate), "-c:a", "pcm_s16le", dst]
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0 or not os.path.exists(dst):
        raise SystemExit(f"ffmpeg failed ({proc.returncode}): {proc.stderr.strip()[:600]}")
    return dst


def duration_seconds(wav: str) -> float:
    try:
        with wave.open(wav, "rb") as fh:
            return fh.getnframes() / float(fh.getframerate() or 1)
    except Exception:
        return 0.0


def transcribe_local(wav: str, model: str, language: str | None) -> dict:
    try:
        import whisper
    except Exception as exc:
        raise SystemExit(f"openai-whisper is not importable: {exc}")
    log(f"local whisper: loading model '{model}'")
    m = whisper.load_model(model)
    log("local whisper: decoding")
    kwargs = {"fp16": False}
    if language:
        kwargs["language"] = language
    result = m.transcribe(wav, **kwargs)
    return {
        "engine": "local",
        "model": model,
        "text": (result.get("text") or "").strip(),
        "segments": [
            {"start": s.get("start"), "end": s.get("end"), "text": (s.get("text") or "").strip()}
            for s in result.get("segments") or []
        ],
        "language": result.get("language"),
    }


def unified_key() -> str:
    env = os.environ.get("FREELMAPI_KEY")
    if env:
        return env
    try:
        with open(SECRETS, encoding="utf-8") as fh:
            data = json.load(fh)
        token = ((data.get("providers") or {}).get("freellmapi") or {}).get("token")
    except Exception:
        token = None
    if not token:
        raise SystemExit("no FreeLLMAPI key in state/secrets/providers.json")
    return token


def _post_multipart(path: str, fields: dict, file_field: str, file_path: str) -> dict:
    import uuid

    boundary = "----kraken" + uuid.uuid4().hex
    parts: list[bytes] = []
    for name, value in fields.items():
        parts.append(
            f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n{value}\r\n'.encode()
        )
    parts.append(
        f'--{boundary}\r\nContent-Disposition: form-data; name="{file_field}"; filename="{os.path.basename(file_path)}"\r\n'
        f'Content-Type: audio/wav\r\n\r\n'.encode()
    )
    with open(file_path, "rb") as fh:
        parts.append(fh.read())
    parts.append(f"\r\n--{boundary}--\r\n".encode())
    body = b"".join(parts)
    req = urllib.request.Request(
        BASE + path,
        data=body,
        method="POST",
        headers={
            "Authorization": "Bearer " + unified_key(),
            "Content-Type": f"multipart/form-data; boundary={boundary}",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=600) as resp:
            return json.loads(resp.read())
    except urllib.error.HTTPError as exc:
        raise SystemExit(f"FreeLLMAPI transcription HTTP {exc.code}: {exc.read()[:400].decode('utf-8', 'replace')}")


def transcribe_freellmapi(wav: str, model: str) -> dict:
    # 16 kHz mono PCM s16 is 32 kB/s; keep every chunk under 20 MB (~10 min).
    with wave.open(wav, "rb") as fh:
        rate, channels, width = fh.getframerate(), fh.getnchannels(), fh.getsampwidth()
        total = fh.getnframes()
        frames_per_chunk = int(rate * 60 * 9)  # 9 minutes
        chunks = []
        index = 0
        while True:
            frames = fh.readframes(frames_per_chunk)
            if not frames:
                break
            fd, chunk_path = tempfile.mkstemp(suffix=f"-{index}.wav", dir=os.path.dirname(wav))
            os.close(fd)
            with wave.open(chunk_path, "wb") as out:
                out.setnchannels(channels)
                out.setsampwidth(width)
                out.setframerate(rate)
                out.writeframes(frames)
            chunks.append(chunk_path)
            index += 1
    texts = []
    segments = []
    offset = 0.0
    for chunk in chunks:
        log(f"freellmapi: transcribing chunk {os.path.basename(chunk)}")
        res = _post_multipart("/v1/audio/transcriptions", {"model": model}, "file", chunk)
        text = (res.get("text") or "").strip()
        texts.append(text)
        for seg in res.get("segments") or []:
            segments.append({
                "start": (seg.get("start") or 0) + offset,
                "end": (seg.get("end") or 0) + offset,
                "text": (seg.get("text") or "").strip(),
            })
        offset += duration_seconds(chunk)
        os.remove(chunk)
    return {"engine": "freellmapi", "model": model, "text": " ".join(t for t in texts if t), "segments": segments, "language": None}


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("media")
    ap.add_argument("--engine", choices=["local", "freellmapi", "auto"], default="auto")
    ap.add_argument("--model", default=None)
    ap.add_argument("--language", default=None)
    ap.add_argument("--out", default=None)
    args = ap.parse_args()

    src = os.path.abspath(args.media)
    if not os.path.exists(src):
        log(f"no such file: {src}")
        return 2
    out_base = args.out or os.path.splitext(src)[0]
    workdir = tempfile.mkdtemp(prefix="kraken-asr-")
    wav = os.path.join(workdir, "audio.wav")
    try:
        log(f"input: {src}")
        to_wav(src, wav)
        log(f"wav: {duration_seconds(wav):.1f}s, {os.path.getsize(wav)} bytes")

        engines = [args.engine] if args.engine != "auto" else ["local", "freellmapi"]
        last_error = None
        result = None
        for engine in engines:
            try:
                if engine == "local":
                    result = transcribe_local(wav, args.model or "base", args.language)
                else:
                    result = transcribe_freellmapi(wav, args.model or "auto")
                if result.get("text"):
                    break
                last_error = f"{engine} returned an empty transcript"
                result = None
            except SystemExit as exc:
                last_error = str(exc)
                log(f"{engine} failed: {exc}")
        if not result or not result.get("text"):
            log(f"no transcript produced: {last_error}")
            return 1

        with open(out_base + ".txt", "w", encoding="utf-8", newline="\n") as fh:
            fh.write(result["text"].rstrip() + "\n")
        payload = dict(result, source=src, durationSeconds=round(duration_seconds(wav), 2))
        with open(out_base + ".json", "w", encoding="utf-8", newline="\n") as fh:
            json.dump(payload, fh, ensure_ascii=False, indent=2)
        log(f"wrote {out_base}.txt and {out_base}.json ({len(result['text'])} chars)")
        print(result["text"])
        return 0
    finally:
        shutil.rmtree(workdir, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
