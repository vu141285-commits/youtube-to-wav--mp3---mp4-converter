import { sleep, formatTime, formatBytes, sanitize } from "./util.js";
import { fetchStream, flatten, byteLength, saveAs, GATE_ERROR } from "./download.js";
import { parseVideoId, parsePlaylistId, fetchPlaylist, fetchVideoInfo, fetchFeed, searchVideos, resolveMedia, thumbnailUrl, watchUrl, directDownloadUrl, formatViews, serverBase, setServerBase, checkServer } from "./youtube.js";
import { decodeAudio, maybeResample, encodeWav, computePeaks } from "./audio.js";
import { Waveform } from "./waveform.js";
import * as library from "./library.js";
import * as ui from "./ui.js";

const $ = ui.$;
const WAVE_COLUMNS = 900;
// Bump together with the ?v= on the <script> tag in index.html. The preview can
// serve a cached copy of this file, so the stamp is the quickest way to tell
// whether the page is running the current build: type __appBuild in the console.
window.__appBuild = "2026-12-23yt7";
const LINK_HINT = "Watch, youtu.be, /shorts, /embed, /live and playlist links all work";

function cfg(key, fallback){
  try {
    const r = globalThis.root;
    if (r && r[key] !== undefined && r[key] !== null && r[key] !== "") return r[key];
  } catch (e) {}
  return fallback;
}

const state = {
  cancelled: false,
  busy: false,
  renderToken: 0,
  mode: "wav",
  decoded: null,
  wavBlob: null,
  wavUrl: null,
  mp3Blob: null,
  mp3Url: null,
  mp4Blob: null,
  mp4Url: null,
  title: "",
  videoId: null,
  playlist: null,
  plSelected: new Set(),
  plBatchBusy: false,
};

const plRows = new Map(); // videoId -> { row, statusEl, check }

const waveform = new Waveform($("waveCanvas"), $("audioEl"));

async function renderWav(){
  if (!state.decoded) return;
  const token = ++state.renderToken;
  const depth = +$("depthSelect").value;
  const chSel = $("chSelect").value;
  const srSel = $("srSelect").value;
  const normalize = $("normChk").checked;
  const outCh = Math.min(2, chSel === "orig" ? state.decoded.numberOfChannels : +chSel);
  const outSR = srSel === "orig" ? state.decoded.sampleRate : +srSel;

  $("downloadBtn").disabled = true;
  ui.setProgress("Encoding WAV", "Building " + (depth === 32 ? "32-bit float" : depth + "-bit") + " PCM at " + outSR.toLocaleString() + " Hz", null);
  await sleep(30);

  let buffer;
  try {
    buffer = await maybeResample(state.decoded, outCh, outSR);
  } catch (e){
    ui.hideProgress();
    ui.showError("Could not resample the audio: " + e.message);
    return;
  }
  if (token !== state.renderToken) return;

  let ab;
  try {
    ab = encodeWav(buffer, depth, normalize);
  } catch (e){
    ui.hideProgress();
    ui.showError("Could not encode the WAV file: " + e.message);
    return;
  }
  if (token !== state.renderToken) return;

  if (state.wavUrl) URL.revokeObjectURL(state.wavUrl);
  const blob = new Blob([ab], { type: "audio/wav" });
  state.wavBlob = blob;
  state.wavUrl = URL.createObjectURL(blob);

  ui.showWaveResult();
  $("audioEl").src = state.wavUrl;
  ui.setStats([
    ["Duration", formatTime(buffer.duration)],
    ["Sample rate", buffer.sampleRate.toLocaleString() + " Hz"],
    ["Channels", buffer.numberOfChannels === 1 ? "Mono" : "Stereo"],
    ["Bit depth", depth === 32 ? "32-bit float" : depth + "-bit PCM"],
    ["Size", formatBytes(blob.size)],
  ]);
  waveform.setPeaks(computePeaks(buffer, WAVE_COLUMNS));
  $("downloadBtn").disabled = false;
  ui.hideProgress();
}

function showVideo(blob, qualityLabel){
  ui.showVideoResult(state.mp4Url);
  ui.setStats([["Quality", qualityLabel], ["Size", formatBytes(blob.size)]]);

  const v = $("videoEl");
  v.addEventListener("loadedmetadata", () => {
    ui.setStats([
      ["Duration", formatTime(v.duration)],
      ["Resolution", v.videoWidth ? v.videoWidth + " \u00d7 " + v.videoHeight : qualityLabel],
      ["Quality", qualityLabel],
      ["Size", formatBytes(blob.size)],
    ]);
  }, { once: true });
}

function showMp3(blob, duration){
  const el = $("mp3AudioEl");
  ui.showMp3Result(state.mp3Url);

  const paint = (secs) => {
    const kbps = secs ? Math.round(blob.size * 8 / secs / 1000) : 0;
    ui.setStats([
      ["Duration", formatTime(secs)],
      ["Bitrate", kbps ? "~" + kbps + " kbps" : "\u2014"],
      ["Size", formatBytes(blob.size)],
    ]);
  };
  paint(duration);
  el.addEventListener("loadedmetadata", () => paint(el.duration || duration), { once: true });
}

function clearPreviousResult(){
  state.decoded = null;
  for (const key of ["mp3Url", "mp4Url"]){
    if (state[key]){
      URL.revokeObjectURL(state[key]);
      state[key] = null;
    }
  }
  state.mp3Blob = null;
  state.mp4Blob = null;
  state.renderToken++;
  waveform.clear();
  ui.resetResultPanels();
}

function updateHint(){
  const raw = $("urlInput").value.trim();
  const hint = $("urlHint");
  $("clearBtn").hidden = !raw;

  if (!raw){
    hint.className = "urlHint";
    hint.textContent = LINK_HINT;
  } else if (parsePlaylistId(raw)){
    hint.className = "urlHint is-ok";
    hint.textContent = parseVideoId(raw)
      ? "Playlist link detected \u2014 Convert loads the track list"
      : "Playlist link detected \u2014 Convert loads the track list";
  } else if (parseVideoId(raw)){
    hint.className = "urlHint is-ok";
    hint.textContent = "Link detected \u2014 ready to convert";
  } else {
    hint.className = "urlHint is-bad";
    hint.textContent = "That doesn't look like a YouTube link";
  }
}

function updatePlaylistCount(){
  if (!state.playlist) return;
  ui.setPlaylistCount(state.plSelected.size, state.playlist.videos.length, state.busy);
}

function setRowStatus(videoId, text, tone){
  const r = plRows.get(videoId);
  if (!r) return;
  r.statusEl.textContent = text || "";
  r.statusEl.className = "plRowStatus" + (tone ? " " + tone : "");
  r.row.classList.toggle("is-active", tone === "is-active");
}

async function convertSingle(id){
  const mode = state.mode;
  const isVideo = mode === "mp4";
  const kind = isVideo ? "video" : "audio";
  const requestedQuality = isVideo ? +$("qualSelect").value : 128;

  state.busy = true;
  state.cancelled = false;
  state.videoId = id;
  clearPreviousResult();
  updatePlaylistCount();
  $("goBtn").disabled = true;
  $("goBtn").textContent = "Working";
  $("downloadBtn").disabled = true;
  $("qualSelect").disabled = true;

  try {
    const { mediaUrl, qualityLabel, info } = await resolveMedia(id, {
      mode,
      quality: requestedQuality,
      kind,
      signal: state,
      onStage: (stage, detail) => ui.setProgress(stage, detail, null),
      onTick: null,
    });
    if (state.cancelled) throw new Error("cancelled");

    state.title = info.title || ("YouTube " + kind);
    library.addHistory({
      videoId: id,
      title: state.title,
      author: info.author || "",
      durationSec: info.duration || null,
      durationText: info.duration ? formatTime(info.duration) : "",
      viewCount: null,
      thumbnail: info.image || thumbnailUrl(id),
    });
    if ($("backToWatchBtn")) $("backToWatchBtn").hidden = false;
    ui.showVideoPanel({
      title: state.title,
      meta: [info.duration ? formatTime(info.duration) : null, qualityLabel, id].filter(Boolean).join("  \u00b7  "),
      thumbnail: info.image || thumbnailUrl(id),
    });

    ui.setProgress("Downloading " + kind, "0 B received", isVideo ? null : 0);
    const chunks = await fetchStream(mediaUrl, {
      signal: state,
      maxBytes: isVideo ? (Number(cfg("maxVideoMb", 400)) || 400) * 1048576 : 0,
      onProgress: (recv, total) => ui.setProgress(
        "Downloading " + kind,
        formatBytes(recv) + (total ? " of " + formatBytes(total) : " received"),
        total ? (recv / total) * 100 : null
      ),
    });
    if (state.cancelled) throw new Error("cancelled");

    const received = byteLength(chunks);

    if (isVideo){
      const blob = new Blob(chunks, { type: "video/mp4" });
      chunks.length = 0;
      state.mp4Blob = blob;
      state.mp4Url = URL.createObjectURL(blob);
      ui.setVideoMeta([formatBytes(blob.size) + " MP4", qualityLabel, id]);
      showVideo(blob, qualityLabel);
      ui.hideProgress();
      return;
    }

    if (mode === "mp3"){
      const blob = new Blob(chunks, { type: "audio/mpeg" });
      chunks.length = 0;
      state.mp3Blob = blob;
      state.mp3Url = URL.createObjectURL(blob);
      state.title = state.title || "YouTube audio";
      ui.setVideoMeta([formatBytes(blob.size) + " MP3", qualityLabel, id]);
      showMp3(blob, info.duration || 0);
      ui.hideProgress();
      return;
    }

    ui.setProgress("Decoding audio", formatBytes(received) + " received", null);
    await sleep(30);
    const ab = flatten(chunks);
    chunks.length = 0;

    let decoded;
    try {
      decoded = await decodeAudio(ab);
    } catch (e){
      throw new Error("Your browser could not decode this audio stream. Please try a different video.");
    }
    if (!decoded || !decoded.length) throw new Error("The decoded audio was empty.");
    const maxSec = Number(cfg("maxSeconds", 900)) || 900;
    if (decoded.duration > maxSec + 5){
      throw new Error("That audio is " + formatTime(decoded.duration) + " long. Converting anything over " + Math.round(maxSec / 60) + " minutes to WAV would run out of memory in the browser.");
    }

    state.decoded = decoded;
    ui.setVideoMeta([info.duration ? formatTime(info.duration) : null, "source " + qualityLabel, formatBytes(received), id]);
    await renderWav();
  } catch (e){
    ui.hideProgress();
    if (e && e.message === GATE_ERROR){
      ui.showError("The service answered with a web page instead of the file, so the download can't complete. Please try again in a minute.");
    } else if (e && e.message !== "cancelled"){
      ui.showError(e.message || String(e));
    }
    ui.hideResult();
  } finally {
    state.busy = false;
    $("goBtn").disabled = false;
    $("goBtn").textContent = "Convert";
    $("qualSelect").disabled = false;
    updatePlaylistCount();
  }
}

function renderPlaylist(highlightId){
  const pl = state.playlist;
  const listEl = $("plList");
  listEl.innerHTML = "";
  plRows.clear();

  ui.setPlaylistHeader({
    title: pl.title,
    meta: [pl.author, pl.countText || (pl.videos.length + " tracks")].filter(Boolean).join("  \u00b7  "),
    note: pl.source === "feed"
      ? "Only the latest tracks could be read for this list (lightweight feed) \u2014 the full track list wasn't reachable."
      : (pl.truncated ? "Showing the first " + pl.videos.length + " tracks of a longer list." : ""),
  });

  const digits = String(pl.videos.length).length;
  pl.videos.forEach((v, i) => {
    const row = document.createElement("div");
    row.className = "plRow";
    if (v.videoId === highlightId) row.classList.add("is-active");

    const check = document.createElement("input");
    check.type = "checkbox";
    check.className = "plCheck";
    check.checked = state.plSelected.has(v.videoId);
    check.setAttribute("aria-label", "Select " + v.title);
    check.addEventListener("click", (e) => e.stopPropagation());
    check.addEventListener("change", () => {
      if (check.checked) state.plSelected.add(v.videoId);
      else state.plSelected.delete(v.videoId);
      updatePlaylistCount();
    });

    const img = document.createElement("img");
    img.className = "plThumb";
    img.loading = "lazy";
    img.alt = "";
    img.src = v.thumbnail || thumbnailUrl(v.videoId);

    const info = document.createElement("span");
    info.className = "plInfo";
    const t = document.createElement("span");
    t.className = "plVideoTitle";
    t.textContent = (i + 1) + ". " + v.title;
    const m = document.createElement("span");
    m.className = "plVideoMeta";
    m.textContent = [v.author, v.durationText].filter(Boolean).join("  \u00b7  ");
    info.append(t, m);

    const st = document.createElement("span");
    st.className = "plRowStatus";

    const watchBtn = document.createElement("button");
    watchBtn.type = "button";
    watchBtn.className = "btn ghost small plGetBtn";
    watchBtn.textContent = "Xem";
    watchBtn.title = "Xem video này";
    watchBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      openWatch(v, pl.videos, pl.title || "Danh sách phát");
    });

    const get = document.createElement("button");
    get.type = "button";
    get.className = "btn ghost small plGetBtn";
    get.textContent = "Get";
    get.title = "Convert just this video";
    get.addEventListener("click", (e) => {
      e.stopPropagation();
      convertSingle(v.videoId);
    });

    row.addEventListener("click", (e) => {
      if (e.target === get || e.target === watchBtn || e.target === check) return;
      check.checked = !check.checked;
      check.dispatchEvent(new Event("change"));
    });

    row.append(check, img, info, st, watchBtn, get);
    listEl.append(row);
    plRows.set(v.videoId, { row, statusEl: st, check, index: i, digits });
  });

  updatePlaylistCount();
  ui.setPlaylistStatus(null);
}

async function loadPlaylist(pid, highlightId){
  state.busy = true;
  state.cancelled = false;
  state.videoId = null;
  clearPreviousResult();
  ui.hidePlaylistPanel();
  ui.clearError();
  ui.setPlaylistStatus(null);
  $("goBtn").disabled = true;
  $("goBtn").textContent = "Working";
  $("qualSelect").disabled = true;

  try {
    const pl = await fetchPlaylist(pid, {
      signal: state,
      onStage: (stage, detail) => ui.setProgress(stage, detail, null),
    });
    if (state.cancelled) throw new Error("cancelled");

    state.playlist = pl;
    state.plSelected = new Set(pl.videos.map((v) => v.videoId));
    library.savePlaylistSummary(pl);
    renderPlaylist(highlightId);
    ui.showPlaylistPanel();
    ui.hideProgress();
    const panel = $("playlistPanel");
    const rect = panel.getBoundingClientRect();
    if (rect.top > window.innerHeight * 0.75 || rect.top < 0) panel.scrollIntoView({ behavior: "smooth", block: "start" });
    if (highlightId && plRows.has(highlightId)){
      plRows.get(highlightId).row.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  } catch (e){
    ui.hideProgress();
    ui.hidePlaylistPanel();
    state.playlist = null;
    if (e && e.message !== "cancelled"){
      ui.showError(e.message || String(e));
    }
  } finally {
    state.busy = false;
    $("goBtn").disabled = false;
    $("goBtn").textContent = "Convert";
    $("qualSelect").disabled = false;
    updatePlaylistCount();
  }
}

function saveBlob(blob, filename){
  const url = URL.createObjectURL(blob);
  try {
    saveAs(url, filename);
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 15000);
  }
}

function packLabel(packed){
  if (!packed) return "";
  const files = packed.count + (packed.count === 1 ? " file" : " files");
  return packed.kind === "zip"
    ? files + " packed into one .zip (" + formatBytes(packed.bytes) + ")"
    : files + " saved separately (" + formatBytes(packed.bytes) + ")";
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++){
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

// CRC-32 over a Blob, read in stream chunks so a 400 MB video never lands in
// the JS heap all at once.
async function crc32OfBlob(blob){
  let crc = 0xFFFFFFFF;
  const reader = blob.stream().getReader();
  for (;;){
    const { done, value } = await reader.read();
    if (done) break;
    for (let i = 0; i < value.length; i++){
      crc = CRC_TABLE[(crc ^ value[i]) & 0xFF] ^ (crc >>> 8);
    }
  }
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

// Hand-rolled ZIP writer. Every entry is STORED (no deflate): the payloads are
// already-compressed media, so compressing again only costs CPU. The final Blob
// is assembled from the original file blobs, so nothing is copied in memory.
// Batch size is capped by root.maxZipMb (well under the 4 GB plain-zip limit).
async function buildZip(entries, onProgress){
  const enc = new TextEncoder();
  const now = new Date();
  const dosTime = ((now.getHours() & 31) << 11) | ((now.getMinutes() & 63) << 5) | ((now.getSeconds() >> 1) & 31);
  const dosDate = (((now.getFullYear() - 1980) & 127) << 9) | (((now.getMonth() + 1) & 15) << 5) | (now.getDate() & 31);

  const parts = [];
  const central = [];
  let offset = 0;

  for (let i = 0; i < entries.length; i++){
    const nameBytes = enc.encode(entries[i].name);
    const blob = entries[i].blob;
    const size = blob.size;
    const crc = await crc32OfBlob(blob);

    const local = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true);
    lv.setUint16(8, 0, true);
    lv.setUint16(10, dosTime, true);
    lv.setUint16(12, dosDate, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, size, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    local.set(nameBytes, 30);
    parts.push(local, blob);

    const cd = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, dosTime, true);
    cv.setUint16(14, dosDate, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, size, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    cd.set(nameBytes, 46);
    central.push(cd);

    offset += local.length + size;
    if (onProgress) onProgress(i + 1, entries.length);
  }

  const cdSize = central.reduce((n, c) => n + c.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  return new Blob(parts.concat(central, [eocd]), { type: "application/zip" });
}

// Bundle every finished track into a single .zip so the browser only has to
// accept one download instead of one per video.
export async function packageBatch(entries, zipName){
  if (!entries.length) return null;
  const total = entries.reduce((n, e) => n + e.blob.size, 0);
  const limitMb = Math.max(1, Number(cfg("maxZipMb", 3500)) || 3500);
  const limit = limitMb * 1048576;

  const saveSeparately = (reason) => {
    ui.setProgress("Saving files", reason + " \u2014 saving " + entries.length + " files separately", null);
    for (const e of entries) saveBlob(e.blob, e.name);
    ui.hideProgress();
    return { kind: "separate", count: entries.length, bytes: total, reason };
  };

  if (total > limit) return saveSeparately("Over " + limitMb + " MB");

  try {
    const blob = await buildZip(entries, (done, all) => {
      ui.setProgress(
        "Packaging .zip",
        "File " + done + " of " + all + "  \u00b7  " + formatBytes(total),
        (done / all) * 100
      );
    });
    saveBlob(blob, zipName);
    ui.hideProgress();
    return { kind: "zip", count: entries.length, bytes: blob.size };
  } catch (e){
    return saveSeparately("Packaging failed");
  }
}

async function startBatch(){
  if (state.busy || !state.playlist) return;
  const pl = state.playlist;
  const picked = pl.videos.filter((v) => state.plSelected.has(v.videoId));
  if (!picked.length){
    ui.setPlaylistStatus("Tick at least one video first.", "err");
    return;
  }

  const mode = state.mode;
  const isVideo = mode === "mp4";
  const kind = isVideo ? "video" : "audio";
  const requestedQuality = isVideo ? +$("qualSelect").value : 128;
  const ext = { wav: ".wav", mp3: ".mp3", mp4: ".mp4" }[mode];
  const mime = { wav: "audio/wav", mp3: "audio/mpeg", mp4: "video/mp4" }[mode];
  const zipName = sanitize(pl.title || "playlist") + " - " + mode.toUpperCase() + ".zip";
  // Snapshot of the WAV settings so mid-batch tweaks don't corrupt the run.
  const depth = +$("depthSelect").value;
  const chSel = $("chSelect").value;
  const srSel = $("srSelect").value;
  const normalize = $("normChk").checked;

  const total = picked.length;
  // Results are stored by picked-index so the .zip keeps playlist order even
  // though several tracks finish out of order.
  const results = new Array(total).fill(null);
  const fractions = new Array(total).fill(0);
  const parallel = (() => {
    const cap = Number(cfg("batchConcurrency", 0));
    return cap > 0 ? Math.min(total, cap) : total;
  })();
  let ok = 0, failed = 0, started = 0, active = 0;

  state.busy = true;
  state.plBatchBusy = true;
  state.cancelled = false;
  ui.clearError();
  ui.setPlaylistStatus(null);
  $("goBtn").disabled = true;
  $("goBtn").textContent = "Working";
  $("qualSelect").disabled = true;
  updatePlaylistCount();
  for (const v of picked) setRowStatus(v.videoId, "Queued", "");

  const paint = () => {
    const sum = fractions.reduce((a, b) => a + b, 0);
    const stage = "Batch " + (ok + failed) + "/" + total + (active > 1 ? " \u00b7 " + active + " at once" : "");
    const detail = ok + " ready" + (failed ? " \u00b7 " + failed + " failed" : "") + (active ? " \u00b7 " + active + " working" : "");
    ui.setProgress(stage, detail, Math.min(100, (sum / total) * 100));
  };

  const runOne = async (v, idx) => {
    const mark = (f) => {
      if (f > fractions[idx]) fractions[idx] = f;
      paint();
    };
    setRowStatus(v.videoId, "Working", "is-active");
    const { mediaUrl, qualityLabel, info } = await resolveMedia(v.videoId, {
      mode,
      quality: requestedQuality,
      kind,
      signal: state,
      onStage: () => mark(0.05),
    });
    if (state.cancelled) throw new Error("cancelled");

    mark(0.25);
    const chunks = await fetchStream(mediaUrl, {
      signal: state,
      maxBytes: isVideo ? (Number(cfg("maxVideoMb", 400)) || 400) * 1048576 : 0,
      onProgress: (recv, tot) => mark(tot ? 0.25 + (recv / tot) * (mode === "wav" ? 0.5 : 0.7) : Math.max(0.45, fractions[idx])),
    });
    if (state.cancelled) throw new Error("cancelled");

    const received = byteLength(chunks);
    const fullIdx = pl.videos.findIndex((x) => x.videoId === v.videoId);
    const prefix = String((fullIdx >= 0 ? fullIdx : idx) + 1).padStart(String(pl.videos.length).length, "0") + " - ";
    const base = prefix + sanitize(info.title || v.title || ("video " + v.videoId)) + " [" + v.videoId + "]";

    let blob;
    if (isVideo || mode === "mp3"){
      blob = new Blob(chunks, { type: mime });
      chunks.length = 0;
    } else {
      mark(0.8);
      await sleep(20);
      const ab = flatten(chunks);
      chunks.length = 0;
      let decoded;
      try {
        decoded = await decodeAudio(ab);
      } catch (e){
        throw new Error("browser could not decode this track");
      }
      if (!decoded || !decoded.length) throw new Error("decoded audio was empty");
      if (decoded.duration > (Number(cfg("maxSeconds", 900)) || 900) + 5){
        throw new Error("too long for WAV (" + formatTime(decoded.duration) + ")");
      }
      const outCh = Math.min(2, chSel === "orig" ? decoded.numberOfChannels : +chSel);
      const outSR = srSel === "orig" ? decoded.sampleRate : +srSel;
      const buffer = await maybeResample(decoded, outCh, outSR);
      blob = new Blob([encodeWav(buffer, depth, normalize)], { type: mime });
    }
    if (state.cancelled) throw new Error("cancelled");

    results[idx] = { name: base + ext, blob };
    fractions[idx] = 1;
    setRowStatus(v.videoId, "Done \u00b7 " + formatBytes(blob.size), "is-done");
    ok++;
  };

  // Worker pool: each runner pulls the next unclaimed track, so up to
  // `parallel` tracks resolve, download and encode at the same time.
  const runner = async () => {
    for (;;){
      if (state.cancelled) return;
      const idx = started;
      if (idx >= total) return;
      started++;
      active++;
      paint();
      try {
        await runOne(picked[idx], idx);
      } catch (e){
        if (e && e.message === "cancelled"){
          fractions[idx] = 1;
          throw e;
        }
        failed++;
        fractions[idx] = 1;
        setRowStatus(picked[idx].videoId, "Error", "is-error");
        const r = plRows.get(picked[idx].videoId);
        if (r) r.statusEl.title = e && e.message === GATE_ERROR ? "service hiccup" : String((e && e.message) || e).slice(0, 90);
      } finally {
        active--;
      }
      paint();
    }
  };

  try {
    const settled = await Promise.allSettled(Array.from({ length: parallel }, runner));
    const rejection = settled.find((s) => s.status === "rejected");
    const fatal = rejection ? rejection.reason : null;

    ui.hideProgress();
    const packed = await packageBatch(results.filter(Boolean), zipName);
    const savedAs = packed && packed.kind === "zip" ? " \u2014 " + zipName : "";

    if (fatal && fatal.message === "cancelled"){
      ui.setPlaylistStatus("Batch cancelled after " + ok + (ok === 1 ? " file" : " files") + (failed ? " (" + failed + " failed)" : "") + (packed ? " \u2014 " + packLabel(packed) + savedAs : "") + ".", null);
      for (const v of picked){
        const r = plRows.get(v.videoId);
        if (r && (r.statusEl.textContent === "Queued" || r.statusEl.textContent === "Working")) setRowStatus(v.videoId, "", "");
      }
    } else if (fatal){
      ui.setPlaylistStatus("Batch stopped: " + ((fatal.message) || fatal) + (packed ? " \u2014 " + packLabel(packed) + savedAs : ""), "err");
    } else if (failed && ok){
      ui.setPlaylistStatus("Batch finished: " + packLabel(packed) + savedAs + ", " + failed + " failed. Hover an Error row for the reason.", "err");
    } else if (failed){
      ui.setPlaylistStatus("Batch finished with errors: " + failed + " failed. Hover an Error row for the reason.", "err");
    } else {
      ui.setPlaylistStatus("Batch finished: " + packLabel(packed) + savedAs + ".", "ok");
    }
  } finally {
    state.busy = false;
    state.plBatchBusy = false;
    $("goBtn").disabled = false;
    $("goBtn").textContent = "Convert";
    $("qualSelect").disabled = false;
    updatePlaylistCount();
  }
}

async function convert(){
  if (state.busy) return;
  ui.clearError();

  const raw = $("urlInput").value;
  const pid = parsePlaylistId(raw);
  if (pid){
    await loadPlaylist(pid, parseVideoId(raw));
    return;
  }
  const id = parseVideoId(raw);
  if (!id){
    ui.showError("That doesn't look like a YouTube or playlist link. Try a full URL like https://www.youtube.com/watch?v=dQw4w9WgXcQ or https://www.youtube.com/playlist?list=...");
    return;
  }
  await convertSingle(id);
}

function setMode(mode){
  if (state.mode === mode) return;
  if (state.busy) state.cancelled = true;

  state.mode = mode;
  clearPreviousResult();
  for (const b of document.querySelectorAll(".modeBtn")){
    const on = b.dataset.mode === mode;
    b.classList.toggle("active", on);
    b.setAttribute("aria-selected", on ? "true" : "false");
  }
  $("wavOpts").hidden = mode !== "wav";
  $("mp3Opts").hidden = mode !== "mp3";
  $("mp4Opts").hidden = mode !== "mp4";
  $("downloadBtn").textContent = "Download " + { wav: ".wav", mp3: ".mp3", mp4: ".mp4" }[mode];
  ui.clearError();
  ui.hideProgress();
}

function downloadCurrent(){
  const ext = { wav: ".wav", mp3: ".mp3", mp4: ".mp4" }[state.mode];
  const url = { wav: state.wavUrl, mp3: state.mp3Url, mp4: state.mp4Url }[state.mode];
  if (!url) return;
  saveAs(url, sanitize(state.title) + (state.videoId ? " [" + state.videoId + "]" : "") + ext);
}

function cancel(){
  state.cancelled = true;
  if (state.plBatchBusy) ui.setPlaylistStatus("Cancelling\u2026");
  ui.hideProgress();
  $("goBtn").disabled = false;
  $("goBtn").textContent = "Convert";
}

let renderTimer = null;
function scheduleRender(){
  if (!state.decoded) return;
  clearTimeout(renderTimer);
  renderTimer = setTimeout(renderWav, 60);
}

$("goBtn").addEventListener("click", convert);
$("downloadBtn").addEventListener("click", downloadCurrent);
$("cancelBtn").addEventListener("click", cancel);
$("qualSelect").addEventListener("change", () => {
  if (state.mode !== "mp4" || state.busy || !state.mp4Url) return;
  convertSingle(state.videoId);
});
for (const b of document.querySelectorAll(".modeBtn")) b.addEventListener("click", () => setMode(b.dataset.mode));

$("urlInput").addEventListener("keydown", (e) => { if (e.key === "Enter") convert(); });
$("urlInput").addEventListener("input", () => { ui.clearError(); updateHint(); });
$("clearBtn").addEventListener("click", () => {
  $("urlInput").value = "";
  ui.clearError();
  updateHint();
  $("urlInput").focus();
});
$("pasteBtn").addEventListener("click", async () => {
  try {
    const text = await navigator.clipboard.readText();
    if (text) $("urlInput").value = text.trim();
  } catch (e) {}
  $("urlInput").focus();
  updateHint();
});
for (const id of ["srSelect", "depthSelect", "chSelect", "normChk"]){
  $(id).addEventListener("change", scheduleRender);
}
$("plSelectAllBtn").addEventListener("click", () => {
  if (!state.playlist) return;
  state.plSelected = new Set(state.playlist.videos.map((v) => v.videoId));
  for (const [, r] of plRows) r.check.checked = true;
  updatePlaylistCount();
});
$("plSelectNoneBtn").addEventListener("click", () => {
  state.plSelected.clear();
  for (const [, r] of plRows) r.check.checked = false;
  updatePlaylistCount();
});
$("plDownloadBtn").addEventListener("click", startBatch);
$("plCancelBtn").addEventListener("click", cancel);

function paintServerStatus(msg, tone){
  const el = $("serverStatus");
  if (!el) return;
  el.textContent = msg || "";
  el.className = "srvStatus" + (tone === "ok" ? " is-ok" : tone === "err" ? " is-err" : "");
}

function paintQuickServerMsg(msg, tone){
  const el = $("quickServerMsg");
  if (!el) return;
  el.textContent = msg || "";
  el.className = "qsbMsg" + (tone === "ok" ? " is-ok" : tone === "err" ? " is-err" : "");
}

function syncServerInputs(url){
  if ($("serverInput")) $("serverInput").value = url;
  if ($("quickServerInput")) $("quickServerInput").value = url;
  if ($("wdlServerBase")) $("wdlServerBase").textContent = url;
  if (typeof updateWatchDownloadLinks === "function") updateWatchDownloadLinks();
}

async function testServer(silent, overrideBase){
  const input = $("serverInput");
  const base = (overrideBase || (input ? input.value.trim() : "") || serverBase()).replace(/\/+$/, "");
  if (!silent){
    paintServerStatus("Đang kiểm tra…", "");
    paintQuickServerMsg("Đang kiểm tra kết nối…", "");
  }
  try {
    const h = await checkServer(base);
    const working = h.base || base;
    setServerBase(working);
    syncServerInputs(working);
    const okText = "Đã kết nối (yt-dlp " + (h.ytdlp || "?") + (h.ffmpeg ? ", ffmpeg sẵn sàng" : ", thiếu ffmpeg — chưa xuất MP3/ghép MP4 >360p") + ")";
    paintServerStatus(okText, "ok");
    paintQuickServerMsg(okText, "ok");
    if ($("quickServerBar")) $("quickServerBar").hidden = true;
    return true;
  } catch (e){
    const msg = String((e && e.message) || e);
    paintServerStatus(msg, "err");
    if (!silent){
      if ($("quickServerBar")) $("quickServerBar").hidden = false;
      paintQuickServerMsg(msg, "err");
    }
    return false;
  }
}

if ($("serverInput")){
  $("serverInput").value = serverBase();
  $("serverInput").addEventListener("change", () => testServer(false));
}
if ($("quickServerInput")){
  $("quickServerInput").value = serverBase();
  $("quickServerInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter"){
      e.preventDefault();
      testServer(false, $("quickServerInput").value.trim());
    }
  });
}
if ($("quickServerBtn")){
  $("quickServerBtn").addEventListener("click", () => {
    testServer(false, ($("quickServerInput") ? $("quickServerInput").value.trim() : ""));
  });
}
if ($("serverTestBtn")) $("serverTestBtn").addEventListener("click", () => testServer(false));
if ($("serverDlBtn")) $("serverDlBtn").addEventListener("click", async () => {
  try {
    const res = await fetch("src/yt-dlp-server/server.py");
    if (!res.ok) throw new Error("HTTP " + res.status);
    saveAs(URL.createObjectURL(await res.blob()), "server.py");
  } catch (e){
    ui.showError("Could not fetch server.py from this page. Copy it from src/yt-dlp-server/ in the editor instead.");
  }
});

updateHint();
paintServerStatus("", "");

// ===== YouTube Browse & Watch UI =====
const CAT_QUERIES = {
  all: null,
  music: { q: "nhạc trẻ Việt Nam hay nhất", label: "Âm nhạc" },
  mix: { q: "nhạc remix chill mixtape playlist", label: "Danh sách kết hợp" },
  gaming: { q: "gaming Việt Nam nổi bật", label: "Trò chơi" },
  podcast: { q: "podcast Việt Nam hay", label: "Podcast" },
  news: { q: "tin tức thời sự Việt Nam mới nhất", label: "Tin tức" },
  live: { q: "live stream nhạc trực tiếp", label: "Trực tiếp" },
  animation: { q: "hoạt hình 3D hay", label: "Hoạt hình" },
  diy: { q: "DIY sáng tạo thủ công hướng dẫn", label: "Thủ công" },
  arcade: { q: "game đi cảnh platformer gameplay", label: "Trò chơi đi cảnh" },
  recent: { q: "video nổi bật mới nhất Việt Nam", label: "Mới tải lên gần đây" },
  watched: null,
  recommended: { q: "công nghệ âm thanh review Việt Nam", label: "Đề xuất mới" },
};

const AVATAR_COLORS = [
  "#c62828", "#ad1457", "#6a1b9a", "#283593",
  "#1565c0", "#00695c", "#2e7d32", "#ef6c00",
  "#4e342e", "#37474f",
];

function avatarColor(name){
  const s = String(name || "Y");
  let h = 0;
  for (let i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  return AVATAR_COLORS[Math.abs(h) % AVATAR_COLORS.length];
}

function avatarInitial(name){
  const s = String(name || "Y").trim();
  return s ? s.charAt(0).toUpperCase() : "Y";
}

function fillAvatar(el, v){
  const label = (v && (v.author || v.title)) || "Y";
  el.textContent = "";
  el.style.background = avatarColor(label);
  const src = v && typeof v.channelAvatar === "string" ? v.channelAvatar.trim() : "";
  if (src && /^https:\/\//i.test(src)){
    const img = document.createElement("img");
    img.src = src;
    img.alt = "";
    img.loading = "lazy";
    img.referrerPolicy = "no-referrer";
    img.addEventListener("error", () => {
      img.remove();
      el.textContent = avatarInitial(label);
    }, { once: true });
    el.append(img);
    return;
  }
  el.textContent = avatarInitial(label);
}

function videoViewsText(v){
  if (v && v.viewCountText){
    const raw = String(v.viewCountText).trim();
    return /lượt xem|view/i.test(raw) ? raw : raw + " lượt xem";
  }
  return formatViews(v && v.viewCount);
}

function videoMetaLine(v){
  const parts = [];
  if (v.author) parts.push(v.author);
  const views = videoViewsText(v);
  if (views) parts.push(views);
  if (v.publishedText) parts.push(v.publishedText);
  if (!views && !v.publishedText && v.durationText) parts.push(v.durationText);
  return parts.join(" \u00b7 ") || "YouTube";
}

const uiState = {
  view: "home",        // "home" | "history" | "saved" | "playlists" | "watch" | "shorts" | "webview" | "converter"
  prevBrowseView: "home",
  activeCat: "all",
  feedCat: null,
  feedLoading: false,
  searchResults: [],
  searchQuery: "",
  searchAbort: null,
  currentVideo: null,
  upNext: [],
  upNextLabel: "",
  sidebarCollapsed: false,
  shortsList: [],
  shortsIndex: 0,
  miniVideo: null,
};

function applyTheme(mode){
  const next = library.setTheme(mode);
  if (next === "dark") document.documentElement.setAttribute("data-theme", "dark");
  else document.documentElement.removeAttribute("data-theme");
}

function isMobileViewport(){
  return window.matchMedia && window.matchMedia("(max-width: 960px)").matches;
}

function closeMobileSidebar(){
  const shell = $("appShell");
  const backdrop = $("sidebarBackdrop");
  if (shell) shell.classList.remove("sidebar-open");
  if (backdrop) backdrop.hidden = true;
}

function updateNavActive(target){
  for (const btn of document.querySelectorAll("[data-nav]")){
    btn.classList.toggle("active", btn.dataset.nav === target);
  }
}

function updateCatActive(cat){
  uiState.activeCat = cat;
  for (const btn of document.querySelectorAll(".catBtn")){
    const on = btn.dataset.cat === cat;
    btn.classList.toggle("active", on);
    btn.setAttribute("aria-selected", on ? "true" : "false");
  }
}

function stopWatchPlayer(){
  const frame = $("watchFrame");
  if (frame && frame.getAttribute("src")) frame.setAttribute("src", "");
}

function stopShortsPlayer(){
  const frame = $("shortsFrame");
  if (frame && frame.getAttribute("src")) frame.setAttribute("src", "");
}

function stopWebviewPlayer(){
  const frame = $("webviewFrame");
  if (frame && frame.getAttribute("src")) frame.setAttribute("src", "");
}

function closeMiniPlayer(){
  const frame = $("miniPlayerFrame");
  if (frame && frame.getAttribute("src")) frame.setAttribute("src", "");
  if ($("miniPlayer")) $("miniPlayer").hidden = true;
  uiState.miniVideo = null;
}

function dockMiniPlayer(video){
  if (!video || !video.videoId) return;
  uiState.miniVideo = video;
  stopWatchPlayer();
  stopShortsPlayer();
  $("miniTitle").textContent = video.title || ("YouTube video " + video.videoId);
  $("miniAuthor").textContent = video.author || "YouTube";
  $("miniPlayerFrame").src = "https://www.youtube.com/embed/" + encodeURIComponent(video.videoId) + "?autoplay=1&rel=0";
  $("miniPlayer").hidden = false;
  renderBrowse(uiState.prevBrowseView || "home");
}

let watchFsHistoryPushed = false;

function syncWatchFsUI(active){
  const wrap = $("watchPlayerWrap");
  const bar = $("watchFsBar");
  if (wrap) wrap.classList.toggle("is-fullscreen", active);
  if (bar) bar.hidden = !active;
  document.body.classList.toggle("watch-is-fullscreen", active);
}

function enterWatchFullscreen(){
  const wrap = $("watchPlayerWrap");
  if (!wrap) return;
  syncWatchFsUI(true);
  if (!watchFsHistoryPushed){
    try {
      history.pushState({ watchFs: true }, "", location.href);
      watchFsHistoryPushed = true;
    } catch (e){}
  }
  try {
    const req = wrap.requestFullscreen || wrap.webkitRequestFullscreen;
    if (typeof req === "function" && !document.fullscreenElement){
      const p = req.call(wrap);
      if (p && typeof p.catch === "function") p.catch(() => {});
    }
  } catch (e){}
}

function exitWatchFullscreen({ fromPopState = false } = {}){
  const wrap = $("watchPlayerWrap");
  syncWatchFsUI(false);
  try {
    const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
    if (fsEl && (fsEl === wrap || (wrap && wrap.contains(fsEl)))){
      const exit = document.exitFullscreen || document.webkitExitFullscreen;
      if (typeof exit === "function"){
        const p = exit.call(document);
        if (p && typeof p.catch === "function") p.catch(() => {});
      }
    }
  } catch (e){}
  if (watchFsHistoryPushed){
    watchFsHistoryPushed = false;
    if (!fromPopState){
      try {
        if (history.state && history.state.watchFs) history.back();
      } catch (e){}
    }
  }
}

window.addEventListener("popstate", () => {
  const wrap = $("watchPlayerWrap");
  if (watchFsHistoryPushed || (wrap && wrap.classList.contains("is-fullscreen"))){
    exitWatchFullscreen({ fromPopState: true });
  }
});

document.addEventListener("fullscreenchange", () => {
  const wrap = $("watchPlayerWrap");
  if (!wrap) return;
  if (document.fullscreenElement === wrap){
    syncWatchFsUI(true);
  } else if (!document.fullscreenElement && wrap.classList.contains("is-fullscreen")){
    exitWatchFullscreen();
  }
});

function showView(view){
  if (view !== "watch"){
    exitWatchFullscreen();
    stopWatchPlayer();
  }
  if (view !== "shorts") stopShortsPlayer();
  if (view !== "webview") stopWebviewPlayer();
  if (view === "watch") closeMiniPlayer();
  uiState.view = view;

  const isBrowse = view === "home" || view === "history" || view === "saved" || view === "playlists";
  $("browseView").hidden = !isBrowse;
  $("watchView").hidden = view !== "watch";
  if ($("shortsView")) $("shortsView").hidden = view !== "shorts";
  if ($("webviewView")) $("webviewView").hidden = view !== "webview";
  $("converterView").hidden = view !== "converter";

  if (isBrowse){
    uiState.prevBrowseView = view;
    updateNavActive(view);
  } else if (view === "shorts" || view === "webview" || view === "converter"){
    updateNavActive(view);
    if (view === "converter" && $("backToWatchBtn")) $("backToWatchBtn").hidden = !uiState.currentVideo;
  } else {
    updateNavActive("");
  }

  closeMobileSidebar();
  window.scrollTo({ top: 0, behavior: "auto" });
}

function attachThumbFallback(img, wrap){
  img.referrerPolicy = "no-referrer";
  img.addEventListener("error", () => {
    img.hidden = true;
    const fb = document.createElement("div");
    fb.className = "vCardThumbFallback";
    fb.textContent = "YouTube";
    wrap.append(fb);
  }, { once: true });
}

let openCardMenu = null;
function closeAnyCardMenu(){
  if (!openCardMenu) return;
  openCardMenu.menu.hidden = true;
  openCardMenu.card.classList.remove("menu-open");
  openCardMenu = null;
}

document.addEventListener("click", (e) => {
  if (openCardMenu && !openCardMenu.wrap.contains(e.target)) closeAnyCardMenu();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape"){
    closeAnyCardMenu();
    const wrap = $("watchPlayerWrap");
    if (wrap && wrap.classList.contains("is-fullscreen")) exitWatchFullscreen();
  }
});

function hoverTintFor(name){
  const s = String(name || "Y");
  let h = 0;
  for (let i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  const hue = Math.abs(h) % 360;
  const isDark = document.documentElement.getAttribute("data-theme") === "dark";
  return isDark ? "hsla(" + hue + ", 35%, 24%, 0.45)" : "hsla(" + hue + ", 55%, 94%, 0.9)";
}

function isMixTitle(title){
  return /(?:^|\s)(remix|nonstop|mix|mixtape|playlist|tuyển tập|tuyen tap|liên khúc|lien khuc|mashup)(?:\s|$)/i.test(String(title || ""));
}

function renderVideoGrid(videos, sourceLabel){
  closeAnyCardMenu();
  const grid = $("videoGrid");
  grid.innerHTML = "";

  if (!videos || !videos.length){
    grid.hidden = true;
    return false;
  }

  const savedSet = new Set(library.getSaved().map((x) => x.videoId));
  const frag = document.createDocumentFragment();

  for (const v of videos){
    const card = document.createElement("article");
    card.className = "vCard";
    card.style.setProperty("--cardHoverBg", hoverTintFor(v.author || v.title));

    const thumbBtn = document.createElement("button");
    thumbBtn.type = "button";
    thumbBtn.className = "vCardThumbBtn";
    thumbBtn.setAttribute("aria-label", "Xem " + v.title);

    const img = document.createElement("img");
    img.loading = "lazy";
    img.alt = "";
    img.src = v.thumbnail || thumbnailUrl(v.videoId);
    attachThumbFallback(img, thumbBtn);
    thumbBtn.append(img);

    if (v.durationText){
      const dur = document.createElement("span");
      dur.className = "vCardDur";
      dur.textContent = (isMixTitle(v.title) ? "\u266a " : "") + v.durationText;
      thumbBtn.append(dur);
    }

    thumbBtn.addEventListener("click", () => openWatch(v, videos, sourceLabel));

    const body = document.createElement("div");
    body.className = "vCardBody";

    const avatar = document.createElement("div");
    avatar.className = "chanAvatar";
    avatar.setAttribute("aria-hidden", "true");
    fillAvatar(avatar, v);

    const text = document.createElement("div");
    text.className = "vCardText";

    const titleBtn = document.createElement("button");
    titleBtn.type = "button";
    titleBtn.className = "vCardTitleBtn";
    titleBtn.textContent = v.title;
    titleBtn.addEventListener("click", () => openWatch(v, videos, sourceLabel));

    const meta = document.createElement("div");
    meta.className = "vCardMeta";
    meta.textContent = videoMetaLine(v);
    text.append(titleBtn, meta);

    // 3-dot quick action menu matching YouTube card UI
    const moreWrap = document.createElement("div");
    moreWrap.className = "vCardMoreWrap";

    const moreBtn = document.createElement("button");
    moreBtn.type = "button";
    moreBtn.className = "vCardSaveBtn";
    moreBtn.title = "Thêm tùy chọn";
    moreBtn.setAttribute("aria-label", "Thêm tùy chọn cho " + v.title);
    moreBtn.setAttribute("aria-haspopup", "menu");
    moreBtn.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="5" r="1.4" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none"/><circle cx="12" cy="19" r="1.4" fill="currentColor" stroke="none"/></svg>';

    const menu = document.createElement("div");
    menu.className = "vCardMenu";
    menu.setAttribute("role", "menu");
    menu.hidden = true;

    const addMenuBtn = (label, onClick) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "vCardMenuItem";
      b.setAttribute("role", "menuitem");
      b.textContent = label;
      b.addEventListener("click", (e) => {
        e.stopPropagation();
        closeAnyCardMenu();
        onClick(b);
      });
      menu.append(b);
      return b;
    };

    const addMenuLink = (label, href) => {
      const a = document.createElement("a");
      a.className = "vCardMenuItem";
      a.setAttribute("role", "menuitem");
      a.href = href;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.textContent = label;
      a.addEventListener("click", () => closeAnyCardMenu());
      menu.append(a);
    };

    addMenuBtn("Xem video", () => openWatch(v, videos, sourceLabel));
    addMenuBtn("Thu nhỏ (Mini-player)", () => dockMiniPlayer(v));
    const saveItem = addMenuBtn(savedSet.has(v.videoId) ? "Bỏ khỏi Xem sau" : "Lưu vào Xem sau", () => {
      const res = library.toggleSaved(v);
      saveItem.textContent = res.saved ? "Bỏ khỏi Xem sau" : "Lưu vào Xem sau";
      if (uiState.view === "saved") renderBrowse("saved");
    });

    const sep = document.createElement("div");
    sep.className = "vCardMenuSep";
    menu.append(sep);

    addMenuLink("Tải MP4 (720p)", directDownloadUrl(v.videoId, "mp4", "720"));
    addMenuLink("Tải MP3 (128k)", directDownloadUrl(v.videoId, "mp3"));
    addMenuBtn("Chép link YouTube", () => {
      copyTextWithFeedback(watchUrl(v.videoId));
    });

    moreBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const willOpen = menu.hidden;
      closeAnyCardMenu();
      if (willOpen){
        saveItem.textContent = library.isSaved(v.videoId) ? "Bỏ khỏi Xem sau" : "Lưu vào Xem sau";
        menu.hidden = false;
        card.classList.add("menu-open");
        openCardMenu = { menu, card, wrap: moreWrap };
      }
    });

    moreWrap.append(moreBtn, menu);
    body.append(avatar, text, moreWrap);
    card.append(thumbBtn, body);
    frag.append(card);
  }

  grid.append(frag);
  grid.hidden = false;
  return true;
}

function renderSavedPlaylists(){
  const wrap = $("savedPlaylistsWrap");
  const listEl = $("savedPlaylistsList");
  const pls = library.getPlaylists();
  listEl.innerHTML = "";

  if (!pls.length){
    wrap.hidden = true;
    return false;
  }

  for (const pl of pls){
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "savedPlCard";

    const thumbWrap = document.createElement("div");
    thumbWrap.className = "savedPlThumbWrap";

    const img = document.createElement("img");
    img.className = "savedPlThumb";
    img.loading = "lazy";
    img.referrerPolicy = "no-referrer";
    img.alt = "";
    img.src = (pl.videos[0] && (pl.videos[0].thumbnail || thumbnailUrl(pl.videos[0].videoId))) || "";

    const badge = document.createElement("span");
    badge.className = "savedPlBadge";
    badge.textContent = "Tuyển tập \u00b7 " + pl.videos.length;

    thumbWrap.append(img, badge);

    const title = document.createElement("div");
    title.className = "savedPlTitle";
    title.textContent = pl.title;

    const meta = document.createElement("div");
    meta.className = "savedPlMeta";
    meta.textContent = [pl.author, pl.videos.length + " video"].filter(Boolean).join(" \u00b7 ");

    btn.append(thumbWrap, title, meta);
    btn.addEventListener("click", () => {
      if (pl.videos.length) openWatch(pl.videos[0], pl.videos, pl.title);
    });
    listEl.append(btn);
  }

  wrap.hidden = false;
  return true;
}

function showBrowseEmpty(title, desc){
  $("emptyTitle").textContent = title;
  $("emptyDesc").textContent = desc;
  $("browseEmpty").hidden = false;
}

function renderBrowse(view, { keepBanner = false } = {}){
  showView(view);
  ui.setBrowseLoading(false);
  if (!keepBanner) ui.setBrowseBanner(null);

  const header = $("browseHeader");
  const clearHistBtn = $("clearHistoryBtn");
  const savedPlsWrap = $("savedPlaylistsWrap");
  const chipBar = $("chipBar");
  $("browseEmpty").hidden = true;
  savedPlsWrap.hidden = true;
  clearHistBtn.hidden = true;

  if (view === "home"){
    chipBar.hidden = false;
    let items = [];
    let label = "Trang chủ";

    if (uiState.searchResults.length){
      items = uiState.searchResults;
      if (uiState.feedCat === "all"){
        header.hidden = true;
        label = "Trang chủ";
      } else {
        label = uiState.searchQuery ? uiState.searchQuery : "Kết quả tìm kiếm";
        header.hidden = false;
        $("browseTitle").textContent = label;
        $("browseSub").textContent = items.length + " video";
      }
    } else if (!uiState.feedLoading){
      const seen = new Set();
      const combined = [...library.getHistory(), ...library.getSaved()];
      for (const v of combined){
        if (!seen.has(v.videoId)){
          seen.add(v.videoId);
          items.push(v);
        }
      }
      if (items.length){
        header.hidden = false;
        $("browseTitle").textContent = "Video gần đây của bạn";
        $("browseSub").textContent = items.length + " video đã xem hoặc đã lưu";
      } else {
        header.hidden = true;
      }
    } else {
      header.hidden = true;
      $("videoGrid").hidden = true;
      ui.setBrowseLoading(true);
      return;
    }

    const hasCards = renderVideoGrid(items, label);
    if (!hasCards){
      showBrowseEmpty(
        "Chưa tải được video YouTube",
        "Kiểm tra kết nối mạng hoặc thử bấm lại danh mục phía trên. Bạn cũng có thể dán link YouTube bất kỳ vào ô tìm kiếm để xem ngay."
      );
    }
    return;
  }

  chipBar.hidden = true;

  if (view === "history"){
    const items = library.getHistory();
    header.hidden = false;
    $("browseTitle").textContent = "Video đã xem";
    $("browseSub").textContent = items.length ? items.length + " video đã lưu trên trình duyệt này" : "Chưa có video nào";
    clearHistBtn.hidden = !items.length;
    if (!renderVideoGrid(items, "Video đã xem")){
      showBrowseEmpty(
        "Chưa có lịch sử xem",
        "Khi bạn dán link hoặc mở một video YouTube để xem, lịch sử sẽ tự động xuất hiện tại đây."
      );
    }
    return;
  }

  if (view === "saved"){
    const items = library.getSaved();
    header.hidden = false;
    $("browseTitle").textContent = "Xem sau";
    $("browseSub").textContent = items.length ? items.length + " video đã lưu" : "Chưa có video nào";
    if (!renderVideoGrid(items, "Xem sau")){
      showBrowseEmpty(
        "Danh sách Xem sau đang trống",
        "Bấm nút lưu trên bất kỳ video nào để giữ lại xem sau hoặc chuyển đổi khi rảnh."
      );
    }
    return;
  }

  if (view === "playlists"){
    header.hidden = false;
    $("browseTitle").textContent = "Danh sách phát";
    const pls = library.getPlaylists();
    $("browseSub").textContent = pls.length ? pls.length + " danh sách đã tải" : "Chưa có danh sách phát nào";
    $("videoGrid").hidden = true;
    if (!renderSavedPlaylists()){
      showBrowseEmpty(
        "Chưa có danh sách phát nào",
        "Dán link playlist YouTube vào thanh tìm kiếm phía trên (cần chạy server.py) để xem lần lượt từng bài và tải cả danh sách dưới dạng .zip."
      );
    }
  }
}

function updateWatchSaveBtn(videoId){
  const saved = library.isSaved(videoId);
  const btn = $("watchSaveBtn");
  btn.classList.toggle("is-saved", saved);
  $("watchSaveLabel").textContent = saved ? "Đã lưu" : "Xem sau";
}

function renderUpNext(){
  const listEl = $("upNextList");
  const emptyEl = $("upNextEmpty");
  listEl.innerHTML = "";

  $("upNextTitle").textContent = uiState.upNextLabel || "Tiếp theo";
  const items = uiState.upNext || [];
  $("upNextSub").textContent = items.length ? items.length + " video" : "";

  if (!items.length){
    emptyEl.hidden = false;
    return;
  }
  emptyEl.hidden = true;

  const curId = uiState.currentVideo ? uiState.currentVideo.videoId : null;
  const frag = document.createDocumentFragment();
  for (const v of items){
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "upNextItem" + (v.videoId === curId ? " is-active" : "");

    const thumb = document.createElement("div");
    thumb.className = "upNextThumb";
    const img = document.createElement("img");
    img.loading = "lazy";
    img.referrerPolicy = "no-referrer";
    img.alt = "";
    img.src = v.thumbnail || thumbnailUrl(v.videoId);
    thumb.append(img);
    if (v.durationText){
      const dur = document.createElement("span");
      dur.className = "vCardDur";
      dur.textContent = v.durationText;
      thumb.append(dur);
    }

    const info = document.createElement("div");
    info.className = "upNextInfo";
    const t = document.createElement("div");
    t.className = "upNextItemTitle";
    t.textContent = v.title;
    const m = document.createElement("div");
    m.className = "upNextItemMeta";
    m.textContent = videoMetaLine(v);
    info.append(t, m);

    btn.append(thumb, info);
    btn.addEventListener("click", () => openWatch(v, items, uiState.upNextLabel));
    frag.append(btn);
  }
  listEl.append(frag);
}

function updateWatchDownloadLinks(){
  const v = uiState.currentVideo;
  const baseEl = $("wdlServerBase");
  if (baseEl) baseEl.textContent = serverBase();
  if (!v || !v.videoId) return;

  const q = ($("watchQualSelect") && $("watchQualSelect").value) || "720";
  const mp4Url = directDownloadUrl(v.videoId, "mp4", q);
  const mp3Url = directDownloadUrl(v.videoId, "mp3");
  const audioUrl = directDownloadUrl(v.videoId, "wav");

  if ($("wdlMp4Url")) $("wdlMp4Url").value = mp4Url;
  if ($("wdlMp4Link")) $("wdlMp4Link").href = mp4Url;
  if ($("wdlMp3Url")) $("wdlMp3Url").value = mp3Url;
  if ($("wdlMp3Link")) $("wdlMp3Link").href = mp3Url;
  if ($("wdlAudioUrl")) $("wdlAudioUrl").value = audioUrl;
  if ($("wdlAudioLink")) $("wdlAudioLink").href = audioUrl;
}

async function copyTextWithFeedback(text, btn, inputEl){
  if (!text) return;
  let copied = false;
  try {
    if (navigator.clipboard && navigator.clipboard.writeText){
      await navigator.clipboard.writeText(text);
      copied = true;
    }
  } catch (e){}
  if (!copied && inputEl){
    try {
      inputEl.focus();
      inputEl.select();
      copied = document.execCommand("copy");
    } catch (e){}
  }
  if (!btn) return;
  if (!btn.dataset.origLabel) btn.dataset.origLabel = btn.textContent;
  btn.textContent = copied ? "Đã chép" : "Hãy Ctrl+C";
  clearTimeout(btn._copyTimer);
  btn._copyTimer = setTimeout(() => {
    btn.textContent = btn.dataset.origLabel;
  }, 1800);
}

function paintWatchHeader(video){
  $("watchTitle").textContent = video.title || ("YouTube video " + video.videoId);
  $("watchAuthor").textContent = video.author || "YouTube";
  fillAvatar($("watchAvatar"), video);
  const parts = [];
  const views = videoViewsText(video);
  if (views) parts.push(views);
  if (video.publishedText) parts.push(video.publishedText);
  if (video.durationText) parts.push(video.durationText);
  parts.push("ID: " + video.videoId);
  $("watchMeta").textContent = parts.join(" \u00b7 ");
  $("watchExternalLink").href = watchUrl(video.videoId);
  updateWatchSaveBtn(video.videoId);
  updateWatchDownloadLinks();
}

function openWatch(video, queue, queueLabel){
  if (!video || !video.videoId) return;
  const v = {
    videoId: video.videoId,
    title: video.title || ("YouTube video " + video.videoId),
    author: video.author || "",
    channelAvatar: video.channelAvatar || "",
    durationSec: typeof video.durationSec === "number" ? video.durationSec : null,
    durationText: video.durationText || (typeof video.durationSec === "number" ? formatTime(video.durationSec) : ""),
    viewCount: typeof video.viewCount === "number" ? video.viewCount : null,
    viewCountText: video.viewCountText || "",
    publishedText: video.publishedText || "",
    thumbnail: video.thumbnail || thumbnailUrl(video.videoId),
  };

  uiState.currentVideo = v;
  state.videoId = v.videoId;
  $("urlInput").value = watchUrl(v.videoId);
  updateHint();

  if (Array.isArray(queue) && queue.length){
    uiState.upNext = queue;
    uiState.upNextLabel = queueLabel || "Tiếp theo";
  } else if (!uiState.upNext.length){
    uiState.upNext = library.getHistory().filter((x) => x.videoId !== v.videoId).slice(0, 15);
    uiState.upNextLabel = "Video đã xem";
  }

  library.addHistory(v);
  showView("watch");
  paintWatchHeader(v);
  renderUpNext();

  $("watchFrame").src = "https://www.youtube.com/embed/" + encodeURIComponent(v.videoId) + "?autoplay=1&rel=0&fs=1&playsinline=1";
  enterWatchFullscreen();

  // Silently enrich title/channel/duration from local yt-dlp server if available
  if (!v.author || v.title === "YouTube video " + v.videoId){
    fetchVideoInfo(v.videoId).then((info) => {
      if (!uiState.currentVideo || uiState.currentVideo.videoId !== v.videoId) return;
      uiState.currentVideo = { ...uiState.currentVideo, ...info };
      library.addHistory(uiState.currentVideo);
      paintWatchHeader(uiState.currentVideo);
    }).catch(() => {});
  }
}

async function loadCategoryFeed(cat = "all", label){
  const key = String(cat || "all");
  if (uiState.searchAbort) uiState.searchAbort.abort();
  const ctrl = new AbortController();
  uiState.searchAbort = ctrl;
  uiState.feedCat = key;
  uiState.feedLoading = true;

  showView("home");
  updateCatActive(key);
  $("chipBar").hidden = false;
  $("browseEmpty").hidden = true;
  $("savedPlaylistsWrap").hidden = true;
  $("videoGrid").hidden = true;
  ui.setBrowseBanner(null);
  ui.setBrowseLoading(true);

  if (key === "all"){
    $("browseHeader").hidden = true;
  } else {
    $("browseHeader").hidden = false;
    $("browseTitle").textContent = label || (CAT_QUERIES[key] && CAT_QUERIES[key].label) || "Đề xuất";
    $("browseSub").textContent = "Đang tải video YouTube...";
  }

  try {
    const res = await fetchFeed(key, { max: 21, signal: ctrl.signal });
    if (ctrl.signal.aborted) return;
    uiState.feedLoading = false;
    ui.setBrowseLoading(false);
    if (res.videos.length){
      uiState.searchResults = res.videos;
      uiState.searchQuery = key === "all" ? "" : (label || (CAT_QUERIES[key] && CAT_QUERIES[key].label) || "");
      if (key !== "all"){
        $("browseSub").textContent = res.videos.length + " video";
      }
      renderVideoGrid(res.videos, uiState.searchQuery || "Trang chủ");
      return;
    }
    throw new Error("empty feed");
  } catch (e){
    if (ctrl.signal.aborted) return;
    uiState.feedLoading = false;
    // Fallback to search endpoint (e.g. when opened directly from local server.py)
    const fallbackQ = (CAT_QUERIES[key] && CAT_QUERIES[key].q) || "nhạc remix Việt Nam nổi bật";
    runSearch(fallbackQ, key === "all" ? "" : (label || (CAT_QUERIES[key] && CAT_QUERIES[key].label) || ""));
  }
}

async function runSearch(query, label){
  const q = String(query || "").trim();
  if (!q) return;

  if (uiState.searchAbort) uiState.searchAbort.abort();
  const ctrl = new AbortController();
  uiState.searchAbort = ctrl;
  uiState.feedCat = label ? uiState.activeCat : null;
  uiState.feedLoading = true;

  showView("home");
  $("chipBar").hidden = false;
  $("browseEmpty").hidden = true;
  $("savedPlaylistsWrap").hidden = true;
  $("videoGrid").hidden = true;
  if (label === "" && uiState.activeCat === "all"){
    $("browseHeader").hidden = true;
  } else {
    $("browseHeader").hidden = false;
    $("browseTitle").textContent = label ? label : "Tìm kiếm: " + q;
    $("browseSub").textContent = "Đang tìm trên YouTube...";
  }
  ui.setBrowseBanner(null);
  ui.setBrowseLoading(true);

  try {
    const res = await searchVideos(q, { max: 21, signal: ctrl.signal });
    if (ctrl.signal.aborted) return;
    uiState.feedLoading = false;
    uiState.searchResults = res.videos;
    uiState.searchQuery = label || q;
    ui.setBrowseLoading(false);
    if (!($("browseHeader").hidden)){
      $("browseSub").textContent = res.videos.length + " video";
    }
    if (!renderVideoGrid(res.videos, uiState.searchQuery)){
      showBrowseEmpty(
        "Không tìm thấy video phù hợp",
        "Thử từ khóa khác hoặc dán trực tiếp link YouTube vào ô tìm kiếm phía trên."
      );
    }
  } catch (e){
    if (ctrl.signal.aborted) return;
    uiState.feedLoading = false;
    ui.setBrowseLoading(false);
    const localPool = [...library.getHistory(), ...library.getSaved()];
    const lower = q.toLowerCase();
    const filtered = localPool.filter((v) =>
      (v.title || "").toLowerCase().includes(lower) || (v.author || "").toLowerCase().includes(lower)
    );
    uiState.searchResults = [];
    uiState.searchQuery = "";
    ui.setBrowseBanner(
      "Không tải được kết quả trực tuyến lúc này. Bạn có thể thử lại hoặc dán trực tiếp link YouTube vào ô tìm kiếm để xem ngay.",
      "err"
    );
    $("browseHeader").hidden = false;
    $("browseTitle").textContent = label || ("Tìm kiếm: " + q);
    $("browseSub").textContent = filtered.length ? filtered.length + " kết quả đã lưu" : "Chưa tải được dữ liệu";
    if (!renderVideoGrid(filtered, "Video đã lưu")){
      showBrowseEmpty(
        "Chưa tải được video YouTube",
        "Bạn vẫn có thể dán trực tiếp link YouTube vào ô tìm kiếm để xem ngay, hoặc mở Cài đặt server để kiểm tra."
      );
    }
  }
}

function handleTopSearch(rawInput){
  const raw = String(rawInput || "").trim();
  if (!raw) return;

  const pid = parsePlaylistId(raw);
  if (pid){
    $("urlInput").value = raw;
    updateHint();
    showView("converter");
    loadPlaylist(pid, parseVideoId(raw));
    return;
  }

  const vid = parseVideoId(raw);
  if (vid){
    openWatch({ videoId: vid, title: "YouTube video " + vid, thumbnail: thumbnailUrl(vid) });
    return;
  }

  updateCatActive("all");
  runSearch(raw);
}

function triggerConvertFromWatch(mode){
  if (!uiState.currentVideo) return;
  const id = uiState.currentVideo.videoId;
  $("urlInput").value = watchUrl(id);
  updateHint();
  setMode(mode);
  showView("converter");
  convertSingle(id);
}

function openServerSetup(){
  showView("converter");
  const det = $("setupDetails");
  if (det){
    det.open = true;
    det.scrollIntoView({ behavior: "smooth", block: "start" });
  }
}

// Top bar events
$("menuToggleBtn").addEventListener("click", () => {
  const shell = $("appShell");
  if (isMobileViewport()){
    const open = shell.classList.toggle("sidebar-open");
    $("sidebarBackdrop").hidden = !open;
    $("menuToggleBtn").setAttribute("aria-expanded", open ? "true" : "false");
  } else {
    uiState.sidebarCollapsed = !uiState.sidebarCollapsed;
    shell.classList.toggle("sidebar-collapsed", uiState.sidebarCollapsed);
    $("menuToggleBtn").setAttribute("aria-expanded", uiState.sidebarCollapsed ? "false" : "true");
  }
});

$("sidebarBackdrop").addEventListener("click", closeMobileSidebar);

$("brandHomeBtn").addEventListener("click", () => {
  updateCatActive("all");
  if (uiState.feedCat === "all" && uiState.searchResults.length){
    renderBrowse("home");
  } else {
    loadCategoryFeed("all");
  }
});

$("topConverterBtn").addEventListener("click", () => showView("converter"));

$("themeToggleBtn").addEventListener("click", () => {
  const isDark = document.documentElement.getAttribute("data-theme") === "dark";
  applyTheme(isDark ? "light" : "dark");
});

$("topSearchForm").addEventListener("submit", (e) => {
  e.preventDefault();
  handleTopSearch($("topSearchInput").value);
});

$("topSearchInput").addEventListener("input", () => {
  $("topClearBtn").hidden = !$("topSearchInput").value.trim();
});

$("topClearBtn").addEventListener("click", () => {
  $("topSearchInput").value = "";
  $("topClearBtn").hidden = true;
  $("topSearchInput").focus();
});

$("topPasteBtn").addEventListener("click", async () => {
  try {
    const text = await navigator.clipboard.readText();
    if (text){
      $("topSearchInput").value = text.trim();
      $("topClearBtn").hidden = false;
      handleTopSearch(text.trim());
      return;
    }
  } catch (e){}
  $("topSearchInput").focus();
});

// Sidebar navigation
for (const btn of document.querySelectorAll("[data-nav]")){
  btn.addEventListener("click", () => {
    const target = btn.dataset.nav;
    if (target === "setup"){
      openServerSetup();
    } else if (target === "shorts"){
      openShortsView();
    } else if (target === "webview"){
      showView("webview");
    } else if (target === "converter"){
      showView("converter");
    } else if (target === "home"){
      updateCatActive("all");
      if (uiState.feedCat === "all" && uiState.searchResults.length){
        renderBrowse("home");
      } else {
        loadCategoryFeed("all");
      }
    } else {
      renderBrowse(target);
    }
  });
}

// Category filter chips
for (const btn of document.querySelectorAll(".catBtn")){
  btn.addEventListener("click", () => {
    const cat = btn.dataset.cat;
    updateCatActive(cat);
    if (cat === "watched"){
      renderBrowse("history");
      return;
    }
    if (cat === "all"){
      loadCategoryFeed("all");
      return;
    }
    const cfgCat = CAT_QUERIES[cat];
    if (cfgCat) loadCategoryFeed(cat, cfgCat.label);
  });
}

$("clearHistoryBtn").addEventListener("click", () => {
  library.clearHistory();
  if (uiState.view === "history") renderBrowse("history");
  else renderBrowse("home");
});

$("emptyPasteBtn").addEventListener("click", async () => {
  try {
    const text = await navigator.clipboard.readText();
    if (text && (parseVideoId(text) || parsePlaylistId(text))){
      $("topSearchInput").value = text.trim();
      $("topClearBtn").hidden = false;
      handleTopSearch(text.trim());
      return;
    }
  } catch (e){}
  $("topSearchInput").focus();
});

$("emptyConverterBtn").addEventListener("click", () => showView("converter"));
$("emptySetupBtn").addEventListener("click", openServerSetup);

// Watch view actions
$("watchBackBtn").addEventListener("click", () => {
  renderBrowse(uiState.prevBrowseView || "home");
});

if ($("watchMiniBtn")){
  $("watchMiniBtn").addEventListener("click", () => {
    if (uiState.currentVideo) dockMiniPlayer(uiState.currentVideo);
  });
}

if ($("watchFsBtn")){
  $("watchFsBtn").addEventListener("click", () => {
    enterWatchFullscreen();
  });
}

if ($("watchExitFsBtn")){
  $("watchExitFsBtn").addEventListener("click", () => {
    exitWatchFullscreen();
  });
}

if ($("watchFsHomeBtn")){
  $("watchFsHomeBtn").addEventListener("click", () => {
    exitWatchFullscreen();
    renderBrowse(uiState.prevBrowseView || "home");
  });
}

// ===== Shorts View Logic =====
function paintShort(){
  const v = uiState.shortsList[uiState.shortsIndex];
  const empty = $("shortsEmpty");
  if (!v || !v.videoId){
    stopShortsPlayer();
    if (empty) empty.hidden = false;
    $("shortsTitle").textContent = "YouTube Shorts";
    $("shortsAuthor").textContent = "";
    return;
  }
  if (empty) empty.hidden = true;
  $("shortsTitle").textContent = v.title || ("Short " + v.videoId);
  $("shortsAuthor").textContent = v.author || "YouTube Shorts";
  $("shortsFrame").src = "https://www.youtube.com/embed/" + encodeURIComponent(v.videoId) + "?autoplay=1&rel=0&playsinline=1";
  $("shortsMp4Link").href = directDownloadUrl(v.videoId, "mp4", "720");
  $("shortsMp3Link").href = directDownloadUrl(v.videoId, "mp3");
  library.addHistory(v);
}

async function loadShortsFeed(){
  $("shortsTitle").textContent = "Đang tải Shorts...";
  try {
    const res = await fetchFeed("shorts", { max: 15 });
    if (res.videos.length){
      uiState.shortsList = res.videos;
      uiState.shortsIndex = 0;
      paintShort();
      return;
    }
  } catch (e){}
  try {
    const res = await searchVideos("youtube shorts Việt Nam hài âm nhạc", { max: 12 });
    if (res.videos.length){
      uiState.shortsList = res.videos;
      uiState.shortsIndex = 0;
      paintShort();
      return;
    }
  } catch (e){}
  const hist = library.getHistory();
  if (hist.length){
    uiState.shortsList = hist.slice(0, 12);
    uiState.shortsIndex = 0;
    paintShort();
  } else {
    $("shortsTitle").textContent = "Chưa có danh sách Shorts";
    $("shortsAuthor").textContent = "Thử tải lại hoặc dán link Shorts vào ô tìm kiếm.";
    if ($("shortsEmpty")) $("shortsEmpty").hidden = false;
  }
}

function openShortsView(initialVideo){
  closeMiniPlayer();
  showView("shorts");
  if (initialVideo && initialVideo.videoId){
    uiState.shortsList = [initialVideo, ...uiState.shortsList.filter((x) => x.videoId !== initialVideo.videoId)];
    uiState.shortsIndex = 0;
    paintShort();
  } else if (uiState.shortsList.length){
    paintShort();
  } else {
    loadShortsFeed();
  }
}

if ($("shortsLoadBtn")) $("shortsLoadBtn").addEventListener("click", loadShortsFeed);
if ($("shortsPrevBtn")) $("shortsPrevBtn").addEventListener("click", () => {
  if (!uiState.shortsList.length) return;
  uiState.shortsIndex = (uiState.shortsIndex - 1 + uiState.shortsList.length) % uiState.shortsList.length;
  paintShort();
});
if ($("shortsNextBtn")) $("shortsNextBtn").addEventListener("click", () => {
  if (!uiState.shortsList.length) return;
  uiState.shortsIndex = (uiState.shortsIndex + 1) % uiState.shortsList.length;
  paintShort();
});
if ($("shortsOpenWatchBtn")) $("shortsOpenWatchBtn").addEventListener("click", () => {
  const v = uiState.shortsList[uiState.shortsIndex];
  if (v) openWatch(v, uiState.shortsList, "Shorts");
});

// ===== WebView YouTube Logic =====
function loadInWebview(raw){
  const s = String(raw || "").trim();
  const wrap = $("webviewFrameWrap");
  const frame = $("webviewFrame");
  const ext = $("webviewExtLink");

  if (!s){
    stopWebviewPlayer();
    wrap.hidden = true;
    ext.href = "https://www.youtube.com";
    return;
  }

  const pid = parsePlaylistId(s);
  const vid = parseVideoId(s);

  if (vid){
    const embed = "https://www.youtube.com/embed/" + encodeURIComponent(vid) + "?autoplay=1&rel=0";
    frame.src = embed;
    wrap.hidden = false;
    ext.href = watchUrl(vid);
    uiState.currentVideo = { videoId: vid, title: "YouTube video " + vid, thumbnail: thumbnailUrl(vid) };
    return;
  }
  if (pid){
    frame.src = "https://www.youtube.com/embed/videoseries?list=" + encodeURIComponent(pid);
    wrap.hidden = false;
    ext.href = "https://www.youtube.com/playlist?list=" + encodeURIComponent(pid);
    return;
  }

  // Fallback for search terms or non-embeddable youtube.com URLs
  stopWebviewPlayer();
  wrap.hidden = true;
  if (/^https?:\/\//i.test(s)){
    ext.href = s;
  } else {
    ext.href = "https://www.youtube.com/results?search_query=" + encodeURIComponent(s);
    runSearch(s);
  }
}

if ($("webviewBar")){
  $("webviewBar").addEventListener("submit", (e) => {
    e.preventDefault();
    loadInWebview($("webviewUrlInput").value);
  });
}
if ($("webviewReloadBtn")){
  $("webviewReloadBtn").addEventListener("click", () => {
    const frame = $("webviewFrame");
    const cur = frame.getAttribute("src");
    if (cur){
      frame.setAttribute("src", "");
      frame.setAttribute("src", cur);
    }
  });
}
for (const btn of document.querySelectorAll("[data-wv-cat]")){
  btn.addEventListener("click", () => {
    const c = btn.dataset.wvCat;
    if (c === "shorts"){
      openShortsView();
    } else {
      updateCatActive(c);
      const q = CAT_QUERIES[c];
      if (q) loadCategoryFeed(c, q.label);
      else loadCategoryFeed("all");
    }
  });
}

// ===== Floating Mini-Player Controls =====
if ($("miniCloseBtn")) $("miniCloseBtn").addEventListener("click", closeMiniPlayer);
if ($("miniExpandBtn")) $("miniExpandBtn").addEventListener("click", () => {
  if (uiState.miniVideo){
    const v = uiState.miniVideo;
    closeMiniPlayer();
    openWatch(v, uiState.upNext, uiState.upNextLabel);
  }
});

$("watchSaveBtn").addEventListener("click", () => {
  if (!uiState.currentVideo) return;
  library.toggleSaved(uiState.currentVideo);
  updateWatchSaveBtn(uiState.currentVideo.videoId);
});

$("watchCopyYtBtn").addEventListener("click", () => {
  if (!uiState.currentVideo) return;
  copyTextWithFeedback(watchUrl(uiState.currentVideo.videoId), $("watchCopyYtBtn"));
});
$("watchQualSelect").addEventListener("change", updateWatchDownloadLinks);
$("wdlMp4Copy").addEventListener("click", () => copyTextWithFeedback($("wdlMp4Url").value, $("wdlMp4Copy"), $("wdlMp4Url")));
$("wdlMp3Copy").addEventListener("click", () => copyTextWithFeedback($("wdlMp3Url").value, $("wdlMp3Copy"), $("wdlMp3Url")));
$("wdlAudioCopy").addEventListener("click", () => copyTextWithFeedback($("wdlAudioUrl").value, $("wdlAudioCopy"), $("wdlAudioUrl")));
$("wdlServerEditBtn").addEventListener("click", openServerSetup);
$("watchWavBtn").addEventListener("click", () => triggerConvertFromWatch("wav"));
$("watchMp3Btn").addEventListener("click", () => triggerConvertFromWatch("mp3"));
$("watchMp4Btn").addEventListener("click", () => triggerConvertFromWatch("mp4"));

// Converter <-> Watch links
if ($("backToWatchBtn")){
  $("backToWatchBtn").addEventListener("click", () => {
    if (uiState.currentVideo) openWatch(uiState.currentVideo, uiState.upNext, uiState.upNextLabel);
  });
}

if ($("watchFromPanelBtn")){
  $("watchFromPanelBtn").addEventListener("click", () => {
    const id = state.videoId || parseVideoId($("urlInput").value);
    if (!id) return;
    openWatch({
      videoId: id,
      title: state.title || $("videoTitle").textContent || ("YouTube video " + id),
      thumbnail: thumbnailUrl(id),
    });
  });
}

// Initialize theme, immediately load live YouTube VN feed, and silently probe local server.py
applyTheme(library.getTheme());
syncServerInputs(serverBase());
loadCategoryFeed("all");
testServer(true);

