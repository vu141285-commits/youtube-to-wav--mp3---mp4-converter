import express from "express";
import type { Request, Response } from "express";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const IS_PROD = process.env.NODE_ENV === "production";
const ID_RE = /^[A-Za-z0-9_-]{11}$/;

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

interface YtVideo {
  videoId: string;
  title: string;
  author: string;
  channelAvatar: string;
  durationText: string;
  durationSec: number | null;
  viewCountText: string;
  publishedText: string;
  thumbnail: string;
}

const FEED_QUERIES: Record<string, string> = {
  all: "nhạc remix chill tin tức công nghệ Việt Nam nổi bật",
  music: "nhạc trẻ Việt Nam hay nhất",
  mix: "nhạc remix nonstop mixtape playlist",
  gaming: "gaming Việt Nam nổi bật",
  podcast: "podcast Việt Nam hay",
  news: "tin tức thời sự Việt Nam mới nhất",
  live: "live stream nhạc trực tiếp",
  diy: "DIY sáng tạo thủ công hướng dẫn",
  animation: "hoạt hình 3D tiên hiệp hay",
  arcade: "game đi cảnh platformer gameplay",
  recent: "video nổi bật mới nhất Việt Nam",
  recommended: "công nghệ âm thanh review Việt Nam",
  shorts: "video ngắn hài hước âm nhạc Việt Nam shorts",
};

const CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_CACHE = 80;
const searchCache = new Map<string, { ts: number; videos: YtVideo[] }>();

function readCache(key: string): YtVideo[] | null {
  const hit = searchCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.ts > CACHE_TTL_MS) {
    searchCache.delete(key);
    return null;
  }
  return hit.videos;
}

function writeCache(key: string, videos: YtVideo[]) {
  if (searchCache.size >= MAX_CACHE) {
    const oldestKey = searchCache.keys().next().value;
    if (oldestKey) searchCache.delete(oldestKey);
  }
  searchCache.set(key, { ts: Date.now(), videos });
}

function parseDurationSec(text: string): number | null {
  const s = String(text || "").trim();
  if (!/^\d+(:\d{1,2}){1,2}$/.test(s)) return null;
  let sec = 0;
  for (const p of s.split(":")) sec = sec * 60 + Number(p);
  return Number.isFinite(sec) ? sec : null;
}

function extractText(obj: any): string {
  if (!obj) return "";
  if (typeof obj.simpleText === "string") return obj.simpleText;
  if (Array.isArray(obj.runs)) {
    return obj.runs.map((r: any) => (r && typeof r.text === "string" ? r.text : "")).join("");
  }
  return "";
}

function extractJsonAfterMarker(html: string, marker: string): string | null {
  const idx = html.indexOf(marker);
  if (idx === -1) return null;
  const start = html.indexOf("{", idx + marker.length);
  if (start === -1) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < html.length; i++) {
    const ch = html[i];
    if (inStr) {
      if (esc) {
        esc = false;
      } else if (ch === "\\") {
        esc = true;
      } else if (ch === '"') {
        inStr = false;
      }
      continue;
    }
    if (ch === '"') {
      inStr = true;
    } else if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) return html.slice(start, i + 1);
    }
  }
  return null;
}

function collectVideosFromData(data: any, max: number): YtVideo[] {
  const out: YtVideo[] = [];
  const seen = new Set<string>();

  const pushVideo = (v: YtVideo | null) => {
    if (!v || !ID_RE.test(v.videoId) || seen.has(v.videoId)) return;
    seen.add(v.videoId);
    out.push(v);
  };

  const walk = (node: any) => {
    if (!node || typeof node !== "object" || out.length >= max) return;

    if (node.videoRenderer && typeof node.videoRenderer === "object") {
      const vr = node.videoRenderer;
      const vid = String(vr.videoId || "");
      if (ID_RE.test(vid)) {
        const durText = extractText(vr.lengthText);
        const thumbs: any[] = vr.thumbnail?.thumbnails || [];
        const bestThumb = thumbs.length ? String(thumbs[thumbs.length - 1]?.url || "") : "";
        const avatarThumbs: any[] =
          vr.channelThumbnailSupportedRenderers?.channelThumbnailWithLinkRenderer?.thumbnail?.thumbnails || [];
        const avatarUrl = avatarThumbs.length ? String(avatarThumbs[0]?.url || "") : "";
        const viewsRaw = extractText(vr.shortViewCountText) || extractText(vr.viewCountText);
        const viewsClean = viewsRaw.replace(/\u00a0/g, " ").trim();
        const publishedClean = extractText(vr.publishedTimeText).replace(/\u00a0/g, " ").trim();
        pushVideo({
          videoId: vid,
          title: extractText(vr.title) || "YouTube video " + vid,
          author: extractText(vr.ownerText) || extractText(vr.shortBylineText) || "YouTube",
          channelAvatar: avatarUrl,
          durationText: durText,
          durationSec: parseDurationSec(durText),
          viewCountText: viewsClean ? (viewsClean.includes("lượt xem") ? viewsClean : viewsClean + " lượt xem") : "",
          publishedText: publishedClean,
          thumbnail: bestThumb || "https://i.ytimg.com/vi/" + vid + "/hqdefault.jpg",
        });
      }
      return;
    }

    if (node.reelItemRenderer && typeof node.reelItemRenderer === "object") {
      const rr = node.reelItemRenderer;
      const vid = String(rr.videoId || "");
      if (ID_RE.test(vid)) {
        const thumbs: any[] = rr.thumbnail?.thumbnails || [];
        const bestThumb = thumbs.length ? String(thumbs[thumbs.length - 1]?.url || "") : "";
        pushVideo({
          videoId: vid,
          title: extractText(rr.headline) || "YouTube Shorts",
          author: "Shorts",
          channelAvatar: "",
          durationText: "",
          durationSec: null,
          viewCountText: extractText(rr.viewCountText).replace(/\u00a0/g, " ").trim(),
          publishedText: "",
          thumbnail: bestThumb || "https://i.ytimg.com/vi/" + vid + "/hqdefault.jpg",
        });
      }
      return;
    }

    if (node.shortsLockupViewModel && typeof node.shortsLockupViewModel === "object") {
      const sm = node.shortsLockupViewModel;
      const ep = sm.onTap?.innertubeCommand?.reelWatchEndpoint;
      const vid = String(ep?.videoId || "");
      if (ID_RE.test(vid)) {
        const thumbs: any[] =
          sm.thumbnailViewModel?.thumbnailViewModel?.image?.sources ||
          ep?.thumbnail?.thumbnails ||
          [];
        const bestThumb = thumbs.length ? String(thumbs[thumbs.length - 1]?.url || "") : "";
        const rawTitle =
          String(sm.overlayMetadata?.primaryText?.content || "").trim() ||
          String(sm.accessibilityText || "").split(",")[0].trim() ||
          "YouTube Shorts";
        const viewsClean = String(sm.overlayMetadata?.secondaryText?.content || "")
          .replace(/\u00a0/g, " ")
          .trim();
        pushVideo({
          videoId: vid,
          title: rawTitle,
          author: "YouTube Shorts",
          channelAvatar: "",
          durationText: "Shorts",
          durationSec: 60,
          viewCountText: viewsClean,
          publishedText: "",
          thumbnail: bestThumb || "https://i.ytimg.com/vi/" + vid + "/hqdefault.jpg",
        });
      }
      return;
    }

    if (Array.isArray(node)) {
      for (const item of node) {
        if (out.length >= max) break;
        walk(item);
      }
      return;
    }

    for (const key of Object.keys(node)) {
      if (out.length >= max) break;
      walk(node[key]);
    }
  };

  walk(data);
  return out.slice(0, max);
}

async function fetchYouTubeSearch(query: string, max: number, shortOnly = false): Promise<YtVideo[]> {
  const cleanQ = query.trim().slice(0, 160);
  const cap = Math.max(1, Math.min(30, max));
  const cacheKey = cleanQ.toLowerCase() + "::" + cap + (shortOnly ? "::short" : "");
  const cached = readCache(cacheKey);
  if (cached) return cached;

  const url =
    "https://www.youtube.com/results?search_query=" +
    encodeURIComponent(cleanQ) +
    "&hl=vi&gl=VN";

  const res = await fetch(url, {
    headers: {
      "User-Agent": USER_AGENT,
      "Accept-Language": "vi-VN,vi;q=0.9,en-US;q=0.7,en;q=0.6",
    },
    signal: AbortSignal.timeout(10000),
  });

  if (!res.ok) {
    throw new Error("YouTube returned HTTP " + res.status);
  }

  const html = await res.text();
  const jsonText =
    extractJsonAfterMarker(html, "var ytInitialData =") ||
    extractJsonAfterMarker(html, 'window["ytInitialData"] =');

  if (!jsonText) {
    throw new Error("Could not parse YouTube search response.");
  }

  const parsed = JSON.parse(jsonText);
  let videos = collectVideosFromData(parsed, shortOnly ? 30 : cap);
  if (shortOnly) {
    const shortList = videos.filter((v) => v.durationSec === null || v.durationSec <= 180);
    if (shortList.length) videos = shortList;
    videos = videos.slice(0, cap);
  }
  if (videos.length) writeCache(cacheKey, videos);
  return videos;
}

async function startServer() {
  const app = express();
  app.disable("x-powered-by");

  app.get("/api/yt/search", async (req: Request, res: Response) => {
    const q = String(req.query.q || "").trim();
    const maxRaw = Number(req.query.max) || 21;
    const max = Math.max(1, Math.min(30, maxRaw));
    if (!q) {
      res.status(400).json({ error: "Missing search query." });
      return;
    }
    try {
      const videos = await fetchYouTubeSearch(q, max);
      res.json({ query: q, videos });
    } catch (err: any) {
      res.status(502).json({ error: err?.message || "Failed to fetch YouTube search." });
    }
  });

  app.get("/api/yt/feed", async (req: Request, res: Response) => {
    const cat = String(req.query.cat || "all").trim().toLowerCase();
    const maxRaw = Number(req.query.max) || 21;
    const max = Math.max(1, Math.min(30, maxRaw));
    const query = FEED_QUERIES[cat] || FEED_QUERIES.all;
    try {
      const videos = await fetchYouTubeSearch(query, max, cat === "shorts");
      res.json({ cat, query, videos });
    } catch (err: any) {
      res.status(502).json({ error: err?.message || "Failed to load YouTube feed." });
    }
  });

  app.get("/api/yt/oembed", async (req: Request, res: Response) => {
    const id = String(req.query.id || "").trim();
    if (!ID_RE.test(id)) {
      res.status(400).json({ error: "Invalid video id." });
      return;
    }
    try {
      const oUrl =
        "https://www.youtube.com/oembed?format=json&url=" +
        encodeURIComponent("https://www.youtube.com/watch?v=" + id);
      const r = await fetch(oUrl, { signal: AbortSignal.timeout(7000) });
      if (!r.ok) {
        res.status(502).json({ error: "oEmbed HTTP " + r.status });
        return;
      }
      const data: any = await r.json();
      res.json({
        videoId: id,
        title: String(data?.title || "YouTube video " + id),
        author: String(data?.author_name || "YouTube"),
        thumbnail: String(data?.thumbnail_url || "https://i.ytimg.com/vi/" + id + "/hqdefault.jpg"),
      });
    } catch (err: any) {
      res.status(502).json({ error: err?.message || "Failed to load video info." });
    }
  });

  if (!IS_PROD) {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, "dist");
    if (fs.existsSync(distDir)) {
      app.use(express.static(distDir));
      app.get("*", (_req: Request, res: Response) => {
        res.sendFile(path.join(distDir, "index.html"));
      });
    }
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log("YouTube WAV server listening on http://localhost:" + PORT);
  });
}

startServer().catch((err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});
