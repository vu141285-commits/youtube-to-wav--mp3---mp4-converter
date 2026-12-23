#!/usr/bin/env python3
"""Companion yt-dlp server for the YouTube to WAV / MP3 / MP4 converter.

Run it on the same machine as your browser:

    pip install yt-dlp
    python server.py            # listens on http://127.0.0.1:8765

When index.html sits two folders above this file, you can open
http://127.0.0.1:8765 directly in your browser (no CORS / file:// / mixed-content
issues). The page also supports connecting cross-origin from another URL.

Endpoints (all GET, CORS `*`):
    /api/health                 -> {"ok":true,"ytdlp":"...","ffmpeg":true/false}
    /api/info?url=<youtube url> -> {"id","title","duration","thumbnail","author"}
    /api/playlist?url=<youtube playlist url>[&max=N]
                                -> {"id","title","author","countText",
                                    "videos":[{"videoId","title","author",
                                               "durationSec","thumbnail"}],
                                    "truncated"}
    /api/search?q=<query>[&max=N]
                                -> {"query","videos":[{"videoId","title",
                                    "author","durationSec","viewCount",
                                    "thumbnail"}]}
    /api/audio?url=<youtube url>  best m4a audio (WAV source; no ffmpeg needed)
    /api/mp3?url=<youtube url>    128 kbps MP3 (needs ffmpeg)
    /api/video?url=<youtube url>[&q=720]  merged MP4 at/below q, up to 2160
                                  (needs ffmpeg to merge above 360p; serves
                                  progressive MP4 when ffmpeg is missing)

Only youtube.com / youtu.be / music.youtube.com / youtube-nocookie.com URLs
are accepted. The server binds 127.0.0.1 by default: do NOT expose it to the
internet without adding authentication.

Env: YTDLP_PORT (default 8765), YTDLP_MAX_PLAYLIST (default 200, hard cap 500),
YTDLP_HOST (default 127.0.0.1).
"""

import json
import mimetypes
import os
import re
import shutil
import subprocess
import sys
import tempfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, unquote, urlparse

PORT = int(os.environ.get("YTDLP_PORT", "8765"))
HOST = os.environ.get("YTDLP_HOST", "127.0.0.1")
MAX_PLAYLIST = max(1, min(500, int(os.environ.get("YTDLP_MAX_PLAYLIST", "200"))))

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
APP_ROOT = os.path.realpath(os.path.join(SCRIPT_DIR, "..", ".."))
APP_INDEX = os.path.join(APP_ROOT, "index.html")
APP_SRC = os.path.realpath(os.path.join(APP_ROOT, "src"))

ID_RE = re.compile(r"^[A-Za-z0-9_-]{11}$")
YT_HOST_RE = re.compile(
    r"(^|\.)(youtube\.com|youtu\.be|music\.youtube\.com|youtube-nocookie\.com)$",
    re.IGNORECASE,
)

INFO_TIMEOUT = 45
PLAYLIST_TIMEOUT = 90
DOWNLOAD_TIMEOUT = 900

MIME_MAP = {
    ".m4a": "audio/mp4",
    ".mp4": "video/mp4",
    ".mp3": "audio/mpeg",
    ".webm": "audio/webm",
    ".opus": "audio/ogg",
    ".ogg": "audio/ogg",
    ".wav": "audio/wav",
    ".aac": "audio/aac",
    ".js": "application/javascript; charset=utf-8",
    ".mjs": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".html": "text/html; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".py": "text/plain; charset=utf-8",
    ".md": "text/plain; charset=utf-8",
    ".txt": "text/plain; charset=utf-8",
}


def ytdlp_base_cmd():
    """Return the argv prefix to run yt-dlp (PATH binary or python -m yt_dlp)."""
    exe = shutil.which("yt-dlp")
    if exe:
        return [exe]
    try:
        probe = subprocess.run(
            [sys.executable, "-c", "import yt_dlp"],
            capture_output=True,
            timeout=10,
        )
        if probe.returncode == 0:
            return [sys.executable, "-m", "yt_dlp"]
    except Exception:
        pass
    return None


def fail(message, status=400):
    return status, {"error": message}


def clean_err(stderr_text, fallback="yt-dlp failed."):
    lines = [ln.strip() for ln in (stderr_text or "").splitlines() if ln.strip()]
    if not lines:
        return fallback
    err_lines = [ln for ln in lines if ln.startswith("ERROR:")]
    msg = err_lines[-1] if err_lines else lines[-1]
    msg = re.sub(r"^ERROR:\s*", "", msg).strip()
    return msg[:300] if msg else fallback


def allow_url(raw):
    """Return a normalized https YouTube URL, or None."""
    if not raw:
        return None
    s = raw.strip()
    if not s:
        return None
    if ID_RE.match(s):
        return "https://www.youtube.com/watch?v=" + s
    if not re.match(r"^https?://", s, re.IGNORECASE):
        s = "https://" + s
    try:
        u = urlparse(s)
    except Exception:
        return None
    host = (u.hostname or "").lower()
    if host.startswith("www."):
        host = host[4:]
    if host.startswith("m."):
        host = host[2:]
    if not YT_HOST_RE.search(host or ""):
        return None
    if host == "youtu.be":
        vid = u.path.strip("/").split("/")[0] if u.path.strip("/") else ""
        if not ID_RE.match(vid or ""):
            return None
        return "https://www.youtube.com/watch?v=" + vid
    return "https://" + (u.hostname or "") + (u.path or "") + (
        ("?" + u.query) if u.query else ""
    )


def run_json(args, timeout):
    base = ytdlp_base_cmd()
    if not base:
        return None, "yt-dlp is not installed (pip install yt-dlp)."
    try:
        p = subprocess.run(
            base + args,
            capture_output=True,
            text=True,
            timeout=timeout,
        )
    except FileNotFoundError:
        return None, "yt-dlp is not installed (pip install yt-dlp)."
    except subprocess.TimeoutExpired:
        return None, "yt-dlp took too long to respond."
    if p.returncode != 0:
        return None, clean_err(p.stderr, "yt-dlp failed.")
    try:
        return json.loads(p.stdout), None
    except Exception:
        return None, "Could not parse yt-dlp output."


def pick_thumb(info, video_id):
    try:
        thumbs = info.get("thumbnails") or []
        best = None
        for t in thumbs:
            u = t.get("url")
            if not u:
                continue
            w = t.get("width") or 0
            if best is None or w > (best[0] or 0):
                best = (w, u)
        if best:
            return best[1]
    except Exception:
        pass
    if video_id and ID_RE.match(video_id):
        return "https://i.ytimg.com/vi/" + video_id + "/hqdefault.jpg"
    return ""


def guess_content_type(path, fallback="application/octet-stream"):
    ext = os.path.splitext(path)[1].lower()
    if ext in MIME_MAP:
        return MIME_MAP[ext]
    guessed, _ = mimetypes.guess_type(path)
    return guessed or fallback


def pick_output_file(tmpdir, preferred_exts=()):
    files = []
    for name in os.listdir(tmpdir):
        full = os.path.join(tmpdir, name)
        if not os.path.isfile(full):
            continue
        lower = name.lower()
        if lower.endswith((".part", ".ytdl", ".temp")):
            continue
        files.append(full)
    if not files:
        return None
    for ext in preferred_exts:
        for f in files:
            if f.lower().endswith(ext):
                return f
    return max(files, key=lambda p: os.path.getsize(p))


class Handler(BaseHTTPRequestHandler):
    server_version = "ytdlp-server/2"

    def log_message(self, fmt, *args):
        try:
            sys.stderr.write("[%s] %s\n" % (self.address_string(), fmt % args))
        except Exception:
            pass

    def handle_one_request(self):
        try:
            super().handle_one_request()
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _add_cors_headers(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "*")
        self.send_header("Access-Control-Expose-Headers", "Content-Disposition, Content-Length")
        self.send_header("Access-Control-Allow-Private-Network", "true")
        self.send_header("Vary", "Origin, Access-Control-Request-Private-Network")
        self.send_header("Cache-Control", "no-store")

    def send_json(self, obj, status=200):
        body = json.dumps(obj).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self._add_cors_headers()
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def send_file(self, path, ctype=None, download_name=None):
        size = os.path.getsize(path)
        self.send_response(200)
        self.send_header("Content-Type", ctype or guess_content_type(path))
        if download_name:
            safe_name = re.sub(r'[^A-Za-z0-9._-]+', '_', str(download_name)).strip('._') or "media"
            self.send_header("Content-Disposition", 'attachment; filename="%s"' % safe_name[:100])
        self._add_cors_headers()
        self.send_header("Content-Length", str(size))
        self.end_headers()
        with open(path, "rb") as f:
            shutil.copyfileobj(f, self.wfile, 65536)

    def do_OPTIONS(self):
        self.send_response(204)
        self._add_cors_headers()
        self.send_header("Content-Length", "0")
        self.end_headers()

    def _try_serve_static(self, path):
        if path == "/" and os.path.isfile(APP_INDEX):
            self.send_file(APP_INDEX, "text/html; charset=utf-8")
            return True
        if path.startswith("/src/"):
            rel = unquote(path[len("/src/"):])
            candidate = os.path.realpath(os.path.join(APP_SRC, rel))
            if (
                os.path.commonpath([APP_SRC, candidate]) == APP_SRC
                and os.path.isfile(candidate)
            ):
                self.send_file(candidate)
                return True
        return False

    def _handle_media(self, path, url, qs):
        arg = lambda k, d="": (qs.get(k, [d])[0] or d)
        base = ytdlp_base_cmd()
        if not base:
            self.send_json(
                {"error": "yt-dlp is not installed (pip install yt-dlp)."},
                500,
            )
            return

        has_ffmpeg = bool(shutil.which("ffmpeg"))

        with tempfile.TemporaryDirectory(prefix="ytdlp_") as tmpdir:
            out_tmpl = os.path.join(tmpdir, "out.%(ext)s")
            preferred = ()
            fallback_ctype = "application/octet-stream"

            if path == "/api/audio":
                preferred = (".m4a", ".mp4", ".webm", ".opus", ".ogg")
                fallback_ctype = "audio/mp4"
                cmd = base + [
                    "--no-playlist",
                    "--no-warnings",
                    "--no-progress",
                    "-f",
                    "bestaudio[ext=m4a]/bestaudio[ext=mp4]/bestaudio/best",
                    "-o",
                    out_tmpl,
                    "--",
                    url,
                ]
            elif path == "/api/mp3":
                if not has_ffmpeg:
                    self.send_json(
                        {
                            "error": "ffmpeg is missing on the server, so MP3 "
                            "encoding is unavailable. Install ffmpeg and restart "
                            "server.py."
                        },
                        500,
                    )
                    return
                preferred = (".mp3",)
                fallback_ctype = "audio/mpeg"
                cmd = base + [
                    "--no-playlist",
                    "--no-warnings",
                    "--no-progress",
                    "-f",
                    "bestaudio/best",
                    "--extract-audio",
                    "--audio-format",
                    "mp3",
                    "--audio-quality",
                    "128K",
                    "-o",
                    out_tmpl,
                    "--",
                    url,
                ]
            else:
                try:
                    q = int(arg("q", "720"))
                except Exception:
                    q = 720
                if q not in (360, 480, 720, 1080, 1440, 2160):
                    q = 720
                preferred = (".mp4", ".mkv", ".webm")
                fallback_ctype = "video/mp4"
                if has_ffmpeg:
                    fmt = (
                        "bestvideo[height<=%d][ext=mp4]+bestaudio[ext=m4a]/"
                        "bestvideo[height<=%d]+bestaudio/"
                        "best[height<=%d][ext=mp4]/best[height<=%d]/best"
                        % (q, q, q, q)
                    )
                    cmd = base + [
                        "--no-playlist",
                        "--no-warnings",
                        "--no-progress",
                        "-f",
                        fmt,
                        "--merge-output-format",
                        "mp4",
                        "-o",
                        out_tmpl,
                        "--",
                        url,
                    ]
                else:
                    cmd = base + [
                        "--no-playlist",
                        "--no-warnings",
                        "--no-progress",
                        "-f",
                        "best[height<=%d][ext=mp4]/best[ext=mp4]/best" % q,
                        "-o",
                        out_tmpl,
                        "--",
                        url,
                    ]

            try:
                proc = subprocess.run(
                    cmd,
                    capture_output=True,
                    text=True,
                    timeout=DOWNLOAD_TIMEOUT,
                )
            except FileNotFoundError:
                self.send_json(
                    {"error": "yt-dlp is not installed (pip install yt-dlp)."},
                    500,
                )
                return
            except subprocess.TimeoutExpired:
                self.send_json(
                    {"error": "yt-dlp took too long to download that media."},
                    504,
                )
                return

            if proc.returncode != 0:
                err_msg = clean_err(proc.stderr, "yt-dlp failed to download this video.")
                self.log_message("yt-dlp error (%s): %s", path, err_msg)
                self.send_json({"error": err_msg}, 502)
                return

            out_file = pick_output_file(tmpdir, preferred)
            if not out_file or os.path.getsize(out_file) == 0:
                err_msg = clean_err(proc.stderr, "yt-dlp produced an empty file.")
                self.log_message("yt-dlp empty output (%s): %s", path, err_msg)
                self.send_json({"error": err_msg}, 502)
                return

            ctype = guess_content_type(out_file, fallback_ctype)
            dl_name = None
            if arg("dl").lower() in ("1", "true", "yes"):
                ext = os.path.splitext(out_file)[1].lower() or ".bin"
                vid_m = re.search(r"(?:[?&]v=|/)([A-Za-z0-9_-]{11})(?:[?&#/]|$)", url)
                vid_part = vid_m.group(1) if vid_m else "media"
                dl_name = "youtube_" + vid_part + ext
            try:
                self.send_file(out_file, ctype, download_name=dl_name)
            except (BrokenPipeError, ConnectionResetError):
                pass

    def do_GET(self):
        u = urlparse(self.path)
        path = u.path.rstrip("/") or "/"
        qs = parse_qs(u.query)
        arg = lambda k, d="": (qs.get(k, [d])[0] or d)

        if path == "/favicon.ico":
            self.send_response(204)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return

        if path == "/":
            if self._try_serve_static("/"):
                return
            self.send_json(
                {
                    "name": "yt-dlp companion server",
                    "health": "/api/health",
                    "docs": "see README.md next to server.py",
                }
            )
            return

        if path.startswith("/src/"):
            if self._try_serve_static(path):
                return
            self.send_json({"error": "Not found."}, 404)
            return

        if path == "/api/health":
            ver = None
            base = ytdlp_base_cmd()
            if base:
                try:
                    ver = subprocess.run(
                        base + ["--version"],
                        capture_output=True,
                        text=True,
                        timeout=15,
                    ).stdout.strip() or None
                except Exception:
                    ver = None
            self.send_json(
                {
                    "ok": True,
                    "ytdlp": ver,
                    "ffmpeg": bool(shutil.which("ffmpeg")),
                    "search": True,
                }
            )
            return

        if path == "/api/info":
            url = allow_url(arg("url"))
            if not url:
                self.send_json(fail("Not a YouTube link.")[1], 400)
                return
            info, err = run_json(
                [
                    "--dump-single-json",
                    "--no-download",
                    "--no-playlist",
                    "--no-warnings",
                    url,
                ],
                INFO_TIMEOUT,
            )
            if err:
                self.send_json({"error": err}, 502)
                return
            vid = info.get("id") or ""
            vc = info.get("view_count")
            try:
                vc = int(vc) if vc is not None else None
            except Exception:
                vc = None
            self.send_json(
                {
                    "id": vid,
                    "title": info.get("title") or ("YouTube video " + vid),
                    "duration": info.get("duration"),
                    "viewCount": vc,
                    "thumbnail": pick_thumb(info, vid),
                    "author": info.get("uploader")
                    or info.get("channel")
                    or "",
                }
            )
            return

        if path == "/api/search":
            q = arg("q").strip()
            if not q:
                self.send_json({"error": "Missing search query."}, 400)
                return
            try:
                cap = max(1, min(36, int(arg("max", "18"))))
            except Exception:
                cap = 18
            info, err = run_json(
                [
                    "--dump-single-json",
                    "--no-download",
                    "--flat-playlist",
                    "--no-warnings",
                    "ytsearch%d:%s" % (cap, q[:160]),
                ],
                PLAYLIST_TIMEOUT,
            )
            if err:
                self.send_json({"error": err}, 502)
                return
            entries = info.get("entries") or []
            videos = []
            for e in entries[:cap]:
                vid = e.get("id") or e.get("url") or ""
                if not ID_RE.match(str(vid or "")):
                    continue
                dur = e.get("duration")
                try:
                    dur = int(dur) if dur is not None else None
                except Exception:
                    dur = None
                vc = e.get("view_count")
                try:
                    vc = int(vc) if vc is not None else None
                except Exception:
                    vc = None
                videos.append(
                    {
                        "videoId": vid,
                        "title": e.get("title") or ("YouTube video " + vid),
                        "author": e.get("uploader")
                        or e.get("channel")
                        or "",
                        "durationSec": dur,
                        "viewCount": vc,
                        "thumbnail": pick_thumb(e, vid),
                    }
                )
            self.send_json({"query": q, "videos": videos})
            return

        if path == "/api/playlist":
            url = allow_url(arg("url"))
            if not url:
                self.send_json({"error": "Not a YouTube playlist link."}, 400)
                return
            try:
                cap = max(1, min(500, int(arg("max", str(MAX_PLAYLIST)))))
            except Exception:
                cap = MAX_PLAYLIST
            info, err = run_json(
                [
                    "--dump-single-json",
                    "--no-download",
                    "--flat-playlist",
                    "--no-warnings",
                    "--playlist-end",
                    str(cap + 1),
                    url,
                ],
                PLAYLIST_TIMEOUT,
            )
            if err:
                self.send_json({"error": err}, 502)
                return
            entries = info.get("entries") or []
            videos = []
            for e in entries[:cap]:
                vid = e.get("id") or e.get("url") or ""
                if not ID_RE.match(str(vid or "")):
                    continue
                dur = e.get("duration")
                try:
                    dur = int(dur) if dur is not None else None
                except Exception:
                    dur = None
                videos.append(
                    {
                        "videoId": vid,
                        "title": e.get("title") or ("YouTube video " + vid),
                        "author": e.get("uploader")
                        or e.get("channel")
                        or "",
                        "durationSec": dur,
                        "thumbnail": pick_thumb(e, vid),
                    }
                )
            pid = info.get("id") or ""
            self.send_json(
                {
                    "id": pid,
                    "title": info.get("title") or ("Playlist " + pid),
                    "author": info.get("uploader") or "",
                    "countText": str(info.get("playlist_count") or len(videos))
                    + " videos",
                    "videos": videos,
                    "truncated": len(entries) > cap,
                }
            )
            return

        if path in ("/api/audio", "/api/mp3", "/api/video"):
            url = allow_url(arg("url"))
            if not url:
                self.send_json({"error": "Not a YouTube link."}, 400)
                return
            self._handle_media(path, url, qs)
            return

        self.send_json({"error": "Unknown endpoint."}, 404)


if __name__ == "__main__":
    if not ytdlp_base_cmd():
        sys.stderr.write(
            "yt-dlp not found. Install it first: pip install yt-dlp\n"
        )
    print("yt-dlp server on http://%s:%d" % (HOST, PORT), flush=True)
    print("ffmpeg: %s" % ("found" if shutil.which("ffmpeg") else "MISSING"), flush=True)
    if os.path.isfile(APP_INDEX):
        print("Open http://%s:%d in your browser to use the app." % (HOST, PORT), flush=True)
    ThreadingHTTPServer((HOST, PORT), Handler).serve_forever()
