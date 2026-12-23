export function sleep(ms){
  return new Promise((r) => setTimeout(r, ms));
}

export function formatTime(sec){
  if (!isFinite(sec)) return "-:--";
  sec = Math.max(0, Math.round(sec));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return (h ? h + ":" + String(m).padStart(2, "0") : m) + ":" + String(s).padStart(2, "0");
}

export function formatBytes(b){
  if (!b) return "0 B";
  const u = ["B", "KB", "MB", "GB"];
  let i = 0, n = b;
  while (n >= 1024 && i < u.length - 1){ n /= 1024; i++; }
  return (n < 10 ? n.toFixed(1) : Math.round(n)) + " " + u[i];
}

export function sanitize(name){
  return String(name || "audio")
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 110) || "audio";
}
