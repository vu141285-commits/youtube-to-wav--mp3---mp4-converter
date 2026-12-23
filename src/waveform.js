export class Waveform {
  constructor(canvas, audio){
    this.canvas = canvas;
    this.audio = audio;
    this.peaks = null;
    this._raf = 0;
    this._loop = this._loop.bind(this);

    window.addEventListener("resize", () => this.draw());
    audio.addEventListener("play", () => this.start());
    audio.addEventListener("pause", () => this.stop());
    audio.addEventListener("ended", () => { this.stop(); this.draw(); });
    audio.addEventListener("seeked", () => this.draw());
    audio.addEventListener("loadedmetadata", () => this.draw());
    canvas.addEventListener("click", (e) => this.seekTo(e));
  }

  setPeaks(peaks){
    this.peaks = peaks;
    this.draw();
  }

  clear(){
    this.peaks = null;
    this.stop();
    this.draw();
  }

  start(){
    cancelAnimationFrame(this._raf);
    this._raf = requestAnimationFrame(this._loop);
  }

  stop(){
    cancelAnimationFrame(this._raf);
    this._raf = 0;
  }

  _loop(){
    this.draw();
    this._raf = requestAnimationFrame(this._loop);
  }

  seekTo(e){
    const audio = this.audio;
    if (!audio.duration) return;
    const rect = this.canvas.getBoundingClientRect();
    audio.currentTime = ((e.clientX - rect.left) / rect.width) * audio.duration;
    this.draw();
  }

  draw(){
    const canvas = this.canvas;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = canvas.clientWidth || 600;
    const h = canvas.clientHeight || 96;
    const pw = Math.round(w * dpr);
    const ph = Math.round(h * dpr);
    const ctx = canvas.getContext("2d");

    if (canvas.width !== pw || canvas.height !== ph){
      canvas.width = pw;
      canvas.height = ph;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
    ctx.clearRect(0, 0, w, h);
    if (!this.peaks) return;

    const mid = h / 2;
    const amp = (h / 2) - 6;
    const cols = Math.max(1, Math.round(w));
    const peaks = this.peaks;
    const n = peaks.length / 2;

    const grad = ctx.createLinearGradient(0, 0, w, 0);
    grad.addColorStop(0, "#ff2d55");
    grad.addColorStop(1, "#ff7a18");

    ctx.fillStyle = "rgba(255,255,255,.10)";
    ctx.fillRect(0, mid - 0.5, w, 1);

    ctx.fillStyle = grad;
    for (let x = 0; x < cols; x++){
      const i = Math.min(n - 1, Math.floor(x / cols * n));
      const mn = peaks[i * 2];
      const mx = peaks[i * 2 + 1];
      const top = mid - Math.max(1, mx * amp);
      const bot = mid - Math.min(-1, mn * amp);
      ctx.fillRect(x, top, 1, Math.max(1.5, bot - top));
    }

    const audio = this.audio;
    if (audio.duration){
      ctx.fillStyle = "rgba(255,255,255,.92)";
      ctx.fillRect((audio.currentTime / audio.duration) * w, 0, 1.5, h);
    }
  }
}
