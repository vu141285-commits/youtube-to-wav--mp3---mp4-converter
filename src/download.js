export const GATE_ERROR = "gate::webpage";

function isWebPage(contentType, firstByte){
  const ct = (contentType || "").toLowerCase();
  if (ct.includes("text/html") || ct.includes("application/json") || ct.includes("text/plain")) return true;
  return firstByte === 0x3c;
}

// Plain fetch: the yt-dlp server serves CORS `*`, so no proxy is needed.
export async function fetchStream(url, { onProgress, maxBytes = 0, signal = null } = {}){
  const ctrl = new AbortController();
  if (signal && signal.cancelled) throw new Error("cancelled");
  const canListen = signal && typeof signal.addEventListener === "function";
  const onAbort = () => ctrl.abort();
  if (canListen) signal.addEventListener("abort", onAbort, { once: true });
  let res;
  try {
    res = await fetch(url, { signal: ctrl.signal });
  } catch (e){
    if (signal && signal.cancelled) throw new Error("cancelled");
    if (e && e.name === "AbortError") throw new Error("cancelled");
    throw new Error("Downloading the file failed. Is the yt-dlp server still running?");
  } finally {
    if (canListen) signal.removeEventListener("abort", onAbort);
  }
  if (!res.ok){
    let msg = "";
    try {
      const data = await res.json();
      if (data && data.error) msg = data.error;
    } catch (e) {}
    throw new Error(msg || ("Downloading the file failed (HTTP " + res.status + ")."));
  }
  if (isWebPage(res.headers.get("content-type"))) throw new Error(GATE_ERROR);
  const total = +res.headers.get("content-length") || 0;
  const report = onProgress || (() => {});
  const reader = res.body && res.body.getReader ? res.body.getReader() : null;

  if (!reader){
    const ab = await res.arrayBuffer();
    if (isWebPage(res.headers.get("content-type"), new Uint8Array(ab)[0])) throw new Error(GATE_ERROR);
    report(ab.byteLength, total || ab.byteLength);
    return [new Uint8Array(ab)];
  }

  const chunks = [];
  let received = 0;
  for (;;){
    if (signal && signal.cancelled){
      try { reader.cancel(); } catch (e) {}
      throw new Error("cancelled");
    }
    const { done, value } = await reader.read();
    if (done) break;
    if (!chunks.length && value.length && isWebPage(res.headers.get("content-type"), value[0])){
      try { reader.cancel(); } catch (e) {}
      throw new Error(GATE_ERROR);
    }
    chunks.push(value);
    received += value.length;
    if (maxBytes && received > maxBytes){
      try { reader.cancel(); } catch (e) {}
      throw new Error("That file is larger than " + Math.round(maxBytes / 1048576) + " MB, which is too much to hold in the browser at this quality. Pick a lower quality.");
    }
    report(received, total);
  }
  return chunks;
}

export function byteLength(chunks){
  let n = 0;
  for (const c of chunks) n += c.length;
  return n;
}

export function flatten(chunks){
  const out = new Uint8Array(byteLength(chunks));
  let off = 0;
  for (const c of chunks){ out.set(c, off); off += c.length; }
  return out.buffer;
}

export function saveAs(url, filename){
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
}
