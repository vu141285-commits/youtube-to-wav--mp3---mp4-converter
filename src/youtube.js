import { sleep, formatTime } from "./util.js";

const ID_RE = /^[A-Za-z0-9_-]{11}$/;
// Playlist ids: PL/UU/LL/OL/RD/FL/UL/MO… + payload, plus the 2-letter pseudo lists (WL, LL).
// We stay permissive on the tail so future prefixes keep working.
const PLAYLIST_RE = /^(?:VL)?(?:PL|UU|LL|OL|RD|FL|UL|MO|WL|LM|MH)[A-Za-z0-9-_]{2,}$/i;

export const AUDIO_QUALITY = 128;
export const VIDEO_QUALITIES = ["2160", "1440", "1080", "720", "480", "360"];

const STORE_KEY = "yt-media-tool.ytdlpApi";
const DEFAULT_SERVER = "http://127.0.0.1:8765";

function cfg(key, fallback){
  try {
    const r = globalThis.root;
    if (r && r[key] !== undefined && r[key] !== null && r[key] !== "") return r[key];
  } catch (e) {}
  return fallback;
}

export function serverBase(){
  try {
    const saved = localStorage.getItem(STORE_KEY);
    if (saved && saved.trim()) return saved.trim().replace(/\/+$/, "");
  } catch (e) {}
  try {
    if (typeof location !== "undefined" && /^https?:$/i.test(location.protocol) &&
        (location.hostname === "127.0.0.1" || location.hostname === "localhost") &&
        location.port === "8765"){
      return location.origin.replace(/\/+$/, "");
    }
  } catch (e) {}
  return String(cfg("ytdlpApi", DEFAULT_SERVER)).replace(/\/+$/, "");
}

export function setServerBase(url){
  try { localStorage.setItem(STORE_KEY, String(url || "").trim()); } catch (e) {}
}

function isLocalHttpBlocked(){
  try {
    if (typeof location === "undefined") return false;
    if (location.protocol !== "https:") return false;
    const u = new URL(serverBase());
    return u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost");
  } catch (e){
    return false;
  }
}

function serverHint(){
  return serverBase();
}

function unreachable(){
  if (isLocalHttpBlocked()){
    return new Error(
      "Trình duyệt đang chặn trang HTTPS/iframe này gọi tới " + serverHint() +
      ". Nếu cửa sổ python server.py đã chạy trên máy bạn, hãy mở thẳng " + serverHint() +
      " trên một tab trình duyệt mới để dùng trực tiếp (không bị chặn)."
    );
  }
  return new Error(
    "Không kết nối được tới " + serverHint() +
    ". Hãy kiểm tra cửa sổ python server.py đang chạy (hoặc bấm Test lại). " +
    "Nếu server chạy ở địa chỉ khác, hãy nhập địa chỉ đó vào ô yt-dlp server."
  );
}

async function getJson(url, { signal } = {}){
  const timeout = Math.max(1000, Number(cfg("requestTimeoutMs", 30000)) || 30000);
  const ctrl = new AbortController();
  const canListen = signal && typeof signal.addEventListener === "function";
  const onAbort = () => ctrl.abort();
  if (canListen) signal.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => ctrl.abort(), timeout);
  let res;
  try {
    res = await fetch(url, { signal: ctrl.signal });
  } catch (e){
    if (e && e.name === "AbortError") throw new Error("The yt-dlp server took too long to answer. Is it running?");
    throw unreachable();
  } finally {
    clearTimeout(timer);
    if (canListen) signal.removeEventListener("abort", onAbort);
  }
  let data = null;
  try { data = await res.json(); } catch (e) {}
  if (!res.ok) throw new Error((data && data.error) || ("The yt-dlp server refused the request (HTTP " + res.status + ")."));
  return data || {};
}

export async function checkServer(base){
  const timeout = Math.max(1000, Number(cfg("requestTimeoutMs", 30000)) || 30000);
  const clean = String(base || "").replace(/\/+$/, "");
  // localhost can resolve to ::1 (IPv6) while the server listens on IPv4, or
  // vice versa — so try the other spelling before giving up.
  const candidates = [clean];
  try {
    const u = new URL(clean);
    if (u.hostname === "localhost"){
      const v = new URL(clean);
      v.hostname = "127.0.0.1";
      candidates.push(String(v).replace(/\/+$/, ""));
    } else if (u.hostname === "127.0.0.1"){
      const v = new URL(clean);
      v.hostname = "localhost";
      candidates.push(String(v).replace(/\/+$/, ""));
    }
  } catch (e) {}
  let lastErr = null;
  for (const cand of candidates){
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), Math.min(timeout, 15000));
    try {
      const res = await fetch(cand + "/api/health", { signal: ctrl.signal });
      clearTimeout(timer);
      if (!res.ok) throw new Error("That address answered, but it isn't the yt-dlp server (HTTP " + res.status + ").");
      const data = await res.json().catch(() => ({}));
      if (!data || !data.ok) throw new Error("That address answered, but it isn't the yt-dlp server.");
      data.base = cand;
      return data;
    } catch (e){
      clearTimeout(timer);
      lastErr = e;
      // A wrong-service answer is decisive; only a dead connection tries next.
      if (e && /isn't the yt-dlp server/.test(e.message || "")) throw e;
    }
  }
  if (lastErr && /isn't the yt-dlp server/.test(lastErr.message || "")) throw lastErr;
  throw unreachable();
}

export function parseVideoId(raw){
  const s = String(raw || "").trim();
  if (!s) return null;
  if (ID_RE.test(s)) return s;

  let u;
  try {
    u = new URL(/^https?:\/\//i.test(s) ? s : "https://" + s);
  } catch (e){
    return null;
  }

  const host = u.hostname.toLowerCase().replace(/^www\./, "").replace(/^m\./, "");
  if (host === "youtu.be"){
    const id = u.pathname.split("/").filter(Boolean)[0];
    return ID_RE.test(id || "") ? id : null;
  }
  if (!/(^|\.)youtube\.com$/.test(host) && !/(^|\.)youtube-nocookie\.com$/.test(host)) return null;

  const v = u.searchParams.get("v");
  if (v && ID_RE.test(v)) return v;
  const m = u.pathname.match(/\/(?:shorts|embed|live|v)\/([A-Za-z0-9_-]{11})/);
  return m ? m[1] : null;
}

export function parsePlaylistId(raw){
  const s = String(raw || "").trim();
  if (!s) return null;
  if (s === "WL" || PLAYLIST_RE.test(s)) return s.toUpperCase() === "WL" ? "WL" : s;

  let u;
  try {
    u = new URL(/^https?:\/\//i.test(s) ? s : "https://" + s);
  } catch (e){
    return null;
  }
  const host = u.hostname.toLowerCase().replace(/^www\./, "").replace(/^m\./, "");
  const isYt = host === "youtu.be" || host === "youtube.com" ||
    /(^|\.)youtube\.com$/.test(host) || /(^|\.)youtube-nocookie\.com$/.test(host) ||
    /(^|\.)music\.youtube\.com$/.test(host);
  if (!isYt) return null;

  const list = (u.searchParams.get("list") || "").trim();
  if (!list) return null;
  if (list === "WL") return "WL";
  if (!/^[A-Za-z0-9-_]{2,}$/.test(list)) return null;
  return list;
}

export function parseDurationText(t){
  if (!t || typeof t !== "string") return null;
  const s = t.trim();
  if (!/^\d+(:\d{1,2}){1,2}$/.test(s)) return null;
  let sec = 0;
  for (const p of s.split(":")) sec = sec * 60 + (+p);
  return sec;
}

export function watchUrl(videoId){
  return "https://www.youtube.com/watch?v=" + videoId;
}

export function playlistUrl(playlistId){
  return "https://www.youtube.com/playlist?list=" + playlistId;
}

export function thumbnailUrl(videoId){
  return "https://i.ytimg.com/vi/" + videoId + "/hqdefault.jpg";
}

function describeQuality(mode, quality){
  return mode === "mp4" ? quality + "p" : quality + " kbps";
}

export function streamUrl(videoId, mode, quality){
  const base = serverBase();
  const url = encodeURIComponent(watchUrl(videoId));
  if (mode === "mp4") return base + "/api/video?url=" + url + "&q=" + encodeURIComponent(String(quality || "720"));
  if (mode === "mp3") return base + "/api/mp3?url=" + url;
  return base + "/api/audio?url=" + url;
}

export function directDownloadUrl(videoId, mode, quality){
  return streamUrl(videoId, mode, quality) + "&dl=1";
}

// Single info call, then the media URL is a server stream endpoint —
// no attest, no polling, no conversion-service job.
export async function resolveMedia(videoId, { mode = "wav", quality, kind = "media", onStage, signal } = {}){
  const q = mode === "mp4" ? (Number(quality) || 720) : AUDIO_QUALITY;
  if (onStage) onStage("Contacting yt-dlp server", "Reading the video details");
  if (signal && signal.cancelled) throw new Error("cancelled");

  const info = await getJson(serverBase() + "/api/info?url=" + encodeURIComponent(watchUrl(videoId)), { signal });
  if (signal && signal.cancelled) throw new Error("cancelled");

  return {
    mediaUrl: streamUrl(videoId, mode, q),
    quality: q,
    qualityLabel: describeQuality(mode, q),
    info: {
      title: info.title || "",
      image: info.thumbnail || thumbnailUrl(videoId),
      duration: typeof info.duration === "number" ? info.duration : null,
      author: info.author || "",
    },
  };
}

export async function fetchPlaylist(playlistId, { onStage, signal } = {}){
  const cap = Math.max(1, Math.min(500, Number(cfg("maxPlaylistVideos", 200)) || 200));
  if (onStage) onStage("Loading playlist", "Asking yt-dlp for the track list");
  if (signal && signal.cancelled) throw new Error("cancelled");

  const data = await getJson(
    serverBase() + "/api/playlist?url=" + encodeURIComponent(playlistUrl(playlistId)) + "&max=" + cap,
    { signal }
  );
  if (signal && signal.cancelled) throw new Error("cancelled");

  const videos = (Array.isArray(data.videos) ? data.videos : [])
    .filter((v) => v && ID_RE.test(v.videoId || ""))
    .map((v) => {
      const secs = typeof v.durationSec === "number" ? v.durationSec : null;
      return {
        videoId: v.videoId,
        title: v.title || ("YouTube video " + v.videoId),
        author: v.author || "",
        durationText: secs != null ? formatTime(secs) : "",
        durationSec: secs,
        thumbnail: v.thumbnail || thumbnailUrl(v.videoId),
      };
    });

  if (!videos.length) throw new Error("That playlist came back empty — it may be private, deleted, or the link may be wrong.");

  return {
    id: data.id || playlistId,
    title: data.title || ("Playlist " + playlistId),
    author: data.author || "",
    countText: data.countText || (videos.length + " videos"),
    videos: videos.slice(0, cap),
    truncated: !!data.truncated,
    source: "ytdlp",
  };
}

export function formatViews(count){
  if (typeof count !== "number" || !isFinite(count) || count < 0) return "";
  if (count >= 1e9) return (count / 1e9).toFixed(count >= 1e10 ? 0 : 1).replace(".", ",") + " T lượt xem";
  if (count >= 1e6) return (count / 1e6).toFixed(count >= 1e7 ? 0 : 1).replace(".", ",") + " Tr lượt xem";
  if (count >= 1e3) return Math.round(count / 1e3).toLocaleString("vi-VN") + " N lượt xem";
  return Math.round(count).toLocaleString("vi-VN") + " lượt xem";
}

function normalizeYtItem(v){
  const secs = typeof v.durationSec === "number" ? v.durationSec : null;
  return {
    videoId: v.videoId,
    title: v.title || ("YouTube video " + v.videoId),
    author: v.author || "",
    channelAvatar: v.channelAvatar || "",
    durationSec: secs,
    durationText: v.durationText || (secs != null ? formatTime(secs) : ""),
    viewCount: typeof v.viewCount === "number" ? v.viewCount : null,
    viewCountText: v.viewCountText || "",
    publishedText: v.publishedText || "",
    thumbnail: v.thumbnail || thumbnailUrl(v.videoId),
  };
}

async function fetchSameOriginJson(pathWithQuery, { signal } = {}){
  const ctrl = new AbortController();
  const canListen = signal && typeof signal.addEventListener === "function";
  const onAbort = () => ctrl.abort();
  if (canListen) signal.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => ctrl.abort(), 12000);
  try {
    const res = await fetch(pathWithQuery, { signal: ctrl.signal });
    if (!res.ok) throw new Error("HTTP " + res.status);
    return await res.json();
  } finally {
    clearTimeout(timer);
    if (canListen) signal.removeEventListener("abort", onAbort);
  }
}

export async function fetchVideoInfo(videoId, { signal } = {}){
  if (!ID_RE.test(videoId || "")) throw new Error("Mã video YouTube không hợp lệ.");
  // Try built-in same-origin oEmbed first (fast, no local server required)
  try {
    const data = await fetchSameOriginJson("/api/yt/oembed?id=" + encodeURIComponent(videoId), { signal });
    if (data && data.title) return normalizeYtItem(data);
  } catch (e){
    if (signal && signal.aborted) throw e;
  }
  const info = await getJson(
    serverBase() + "/api/info?url=" + encodeURIComponent(watchUrl(videoId)),
    { signal }
  );
  const secs = typeof info.duration === "number" ? info.duration : null;
  return normalizeYtItem({
    videoId: info.id || videoId,
    title: info.title || ("YouTube video " + videoId),
    author: info.author || "",
    durationSec: secs,
    durationText: secs != null ? formatTime(secs) : "",
    viewCount: typeof info.viewCount === "number" ? info.viewCount : null,
    thumbnail: info.thumbnail || thumbnailUrl(videoId),
  });
}

export async function fetchFeed(cat = "all", { max = 21, signal } = {}){
  const cap = Math.max(1, Math.min(30, Number(max) || 21));
  const data = await fetchSameOriginJson(
    "/api/yt/feed?cat=" + encodeURIComponent(String(cat || "all")) + "&max=" + cap,
    { signal }
  );
  const videos = (Array.isArray(data.videos) ? data.videos : [])
    .filter((v) => v && ID_RE.test(v.videoId || ""))
    .map(normalizeYtItem);
  return { cat: data.cat || cat, query: data.query || "", videos };
}

export async function searchVideos(query, { max = 21, signal } = {}){
  const q = String(query || "").trim();
  if (!q) return { query: "", videos: [] };
  const cap = Math.max(1, Math.min(36, Number(max) || 21));

  // 1. Try built-in same-origin live YouTube search (works on hosted HTTPS site)
  try {
    const data = await fetchSameOriginJson(
      "/api/yt/search?q=" + encodeURIComponent(q) + "&max=" + cap,
      { signal }
    );
    const videos = (Array.isArray(data.videos) ? data.videos : [])
      .filter((v) => v && ID_RE.test(v.videoId || ""))
      .map(normalizeYtItem);
    if (videos.length) return { query: data.query || q, videos };
  } catch (e){
    if (signal && signal.aborted) throw e;
  }

  // 2. Fallback to local yt-dlp companion server (server.py)
  const data = await getJson(
    serverBase() + "/api/search?q=" + encodeURIComponent(q) + "&max=" + cap,
    { signal }
  );
  const videos = (Array.isArray(data.videos) ? data.videos : [])
    .filter((v) => v && ID_RE.test(v.videoId || ""))
    .map(normalizeYtItem);
  return { query: data.query || q, videos };
}

