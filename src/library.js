const HISTORY_KEY = "yt-media-tool.history";
const SAVED_KEY = "yt-media-tool.saved";
const PLAYLISTS_KEY = "yt-media-tool.playlists";
const THEME_KEY = "yt-media-tool.theme";

const MAX_HISTORY = 60;
const MAX_SAVED = 120;
const MAX_PLAYLISTS = 12;

function readJson(key, fallback){
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const data = JSON.parse(raw);
    return data ?? fallback;
  } catch (e){
    return fallback;
  }
}

function writeJson(key, value){
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch (e){}
}

function normalizeVideo(v){
  if (!v || !v.videoId) return null;
  const videoId = String(v.videoId).trim();
  if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) return null;
  const dur = typeof v.durationSec === "number" && isFinite(v.durationSec) ? v.durationSec : null;
  const views = typeof v.viewCount === "number" && isFinite(v.viewCount) ? v.viewCount : null;
  return {
    videoId,
    title: String(v.title || ("YouTube video " + videoId)),
    author: String(v.author || ""),
    channelAvatar: String(v.channelAvatar || ""),
    durationSec: dur,
    durationText: String(v.durationText || ""),
    viewCount: views,
    viewCountText: String(v.viewCountText || ""),
    publishedText: String(v.publishedText || ""),
    thumbnail: String(v.thumbnail || ("https://i.ytimg.com/vi/" + videoId + "/hqdefault.jpg")),
    addedAt: Number(v.addedAt) || Date.now(),
  };
}

export function getHistory(){
  const list = readJson(HISTORY_KEY, []);
  return Array.isArray(list) ? list.map(normalizeVideo).filter(Boolean) : [];
}

export function addHistory(video){
  const item = normalizeVideo({ ...video, addedAt: Date.now() });
  if (!item) return getHistory();
  const next = [item, ...getHistory().filter((v) => v.videoId !== item.videoId)].slice(0, MAX_HISTORY);
  writeJson(HISTORY_KEY, next);
  return next;
}

export function clearHistory(){
  writeJson(HISTORY_KEY, []);
  return [];
}

export function getSaved(){
  const list = readJson(SAVED_KEY, []);
  return Array.isArray(list) ? list.map(normalizeVideo).filter(Boolean) : [];
}

export function isSaved(videoId){
  return getSaved().some((v) => v.videoId === videoId);
}

export function toggleSaved(video){
  const item = normalizeVideo({ ...video, addedAt: Date.now() });
  if (!item) return { saved: false, list: getSaved() };
  const current = getSaved();
  const exists = current.some((v) => v.videoId === item.videoId);
  const next = exists
    ? current.filter((v) => v.videoId !== item.videoId)
    : [item, ...current].slice(0, MAX_SAVED);
  writeJson(SAVED_KEY, next);
  return { saved: !exists, list: next };
}

export function getPlaylists(){
  const list = readJson(PLAYLISTS_KEY, []);
  if (!Array.isArray(list)) return [];
  return list
    .filter((p) => p && p.id && Array.isArray(p.videos) && p.videos.length)
    .map((p) => ({
      id: String(p.id),
      title: String(p.title || ("Playlist " + p.id)),
      author: String(p.author || ""),
      countText: String(p.countText || (p.videos.length + " video")),
      videos: p.videos.map(normalizeVideo).filter(Boolean),
      savedAt: Number(p.savedAt) || Date.now(),
    }));
}

export function savePlaylistSummary(pl){
  if (!pl || !pl.id || !Array.isArray(pl.videos) || !pl.videos.length) return getPlaylists();
  const entry = {
    id: String(pl.id),
    title: String(pl.title || ("Playlist " + pl.id)),
    author: String(pl.author || ""),
    countText: String(pl.countText || (pl.videos.length + " video")),
    videos: pl.videos.slice(0, 100).map(normalizeVideo).filter(Boolean),
    savedAt: Date.now(),
  };
  const next = [entry, ...getPlaylists().filter((p) => p.id !== entry.id)].slice(0, MAX_PLAYLISTS);
  writeJson(PLAYLISTS_KEY, next);
  return next;
}

export function getTheme(){
  try {
    const saved = localStorage.getItem(THEME_KEY);
    if (saved === "dark" || saved === "light") return saved;
  } catch (e){}
  return "light";
}

export function setTheme(mode){
  const next = mode === "dark" ? "dark" : "light";
  try { localStorage.setItem(THEME_KEY, next); } catch (e){}
  return next;
}
