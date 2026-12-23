export const $ = (id) => document.getElementById(id);

export function showError(msg){
  $("errorEl").textContent = msg;
  $("errorEl").hidden = false;
}

export function clearError(){
  $("errorEl").hidden = true;
  $("errorEl").textContent = "";
}

export function setProgress(stage, detail, percent){
  $("progressPanel").hidden = false;
  $("stageEl").textContent = stage;
  if (detail !== undefined) $("detailEl").textContent = detail || "";

  const fill = $("barFill");
  if (percent === null || percent === undefined){
    fill.classList.add("indet");
    fill.style.width = "";
    $("pctEl").textContent = "";
  } else {
    fill.classList.remove("indet");
    fill.style.width = Math.max(0, Math.min(100, percent)) + "%";
    $("pctEl").textContent = Math.round(percent) + "%";
  }
}

export function hideProgress(){
  $("progressPanel").hidden = true;
  $("barFill").classList.remove("indet");
  $("barFill").style.width = "0%";
}

export function showVideoPanel({ title, meta, thumbnail }){
  if (thumbnail){
    const img = $("thumbImg");
    img.classList.remove("loaded");
    img.onload = () => img.classList.add("loaded");
    img.src = thumbnail;
  }
  $("videoTitle").textContent = title;
  $("videoMeta").textContent = meta;
  $("videoPanel").hidden = false;
}

function reveal(el){
  const rect = el.getBoundingClientRect();
  if (rect.top > window.innerHeight * 0.75) el.scrollIntoView({ behavior: "smooth", block: "start" });
}

export function setVideoMeta(parts){
  $("videoMeta").textContent = parts.filter(Boolean).join("  \u00b7  ");
}

export function setStats(pairs){
  $("statsEl").innerHTML = pairs
    .map(([k, v]) => '<span class="chip">' + k + " <b>" + v + "</b></span>")
    .join("");
}

export function showWaveResult(){
  $("waveSection").hidden = false;
  $("mp3Section").hidden = true;
  $("videoSection").hidden = true;
  $("resultPanel").hidden = false;
  $("downloadBtn").textContent = "Download .wav";
  $("downloadBtn").disabled = false;
  reveal($("resultPanel"));
}

export function showVideoResult(src){
  $("waveSection").hidden = true;
  $("mp3Section").hidden = true;
  $("videoSection").hidden = false;
  $("resultPanel").hidden = false;
  $("downloadBtn").textContent = "Download .mp4";
  $("downloadBtn").disabled = false;
  $("videoEl").src = src;
  reveal($("resultPanel"));
}

export function showMp3Result(src){
  $("waveSection").hidden = true;
  $("mp3Section").hidden = false;
  $("videoSection").hidden = true;
  $("resultPanel").hidden = false;
  $("downloadBtn").textContent = "Download .mp3";
  $("downloadBtn").disabled = false;
  $("mp3AudioEl").src = src;
  reveal($("resultPanel"));
}

export function hideResult(){
  $("resultPanel").hidden = true;
}

export function resetResultPanels(){
  $("videoPanel").hidden = true;
  $("resultPanel").hidden = true;
  $("audioEl").removeAttribute("src");
  $("mp3AudioEl").removeAttribute("src");
  $("videoEl").removeAttribute("src");
}

export function showPlaylistPanel(){
  $("playlistPanel").hidden = false;
}

export function hidePlaylistPanel(){
  $("playlistPanel").hidden = true;
}

export function setPlaylistHeader({ title, meta, note }){
  $("plTitle").textContent = title || "";
  $("plMeta").textContent = meta || "";
  const n = $("plNote");
  if (note){
    n.textContent = note;
    n.hidden = false;
  } else {
    n.textContent = "";
    n.hidden = true;
  }
}

export function setPlaylistStatus(msg, tone){
  const el = $("plStatus");
  if (!msg){
    el.hidden = true;
    el.textContent = "";
    el.className = "plStatus";
    return;
  }
  el.hidden = false;
  el.textContent = msg;
  el.className = "plStatus" + (tone === "ok" ? " is-ok" : tone === "err" ? " is-err" : "");
}

export function setPlaylistCount(selected, total, busy){
  $("plCountEl").textContent = total ? selected + " of " + total + " selected" : "";
  const btn = $("plDownloadBtn");
  btn.textContent = total ? "Download selected (" + selected + ")" : "Download selected";
  btn.disabled = busy || !selected;
  $("plCancelBtn").hidden = !busy;
}

export function setBrowseBanner(msg, tone){
  const el = $("browseBanner");
  if (!el) return;
  if (!msg){
    el.hidden = true;
    el.textContent = "";
    el.className = "browseBanner";
    return;
  }
  el.hidden = false;
  el.textContent = msg;
  el.className = "browseBanner" + (tone === "err" ? " is-err" : "");
}

export function setBrowseLoading(loading){
  const el = $("browseLoading");
  if (el) el.hidden = !loading;
}

