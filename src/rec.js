// ?rec=1, for filming only: records the call audio inside the page, because an iPhone screen
// recording drops the audio of a live call (15 Dec). Left channel: Manow (Live's voice as played),
// right: the customer's mic. The file is offered as a download when the call ends.
// Sticky (15 Dec: a full take opened without ?rec=1 and lost its audio): ?rec=1 turns it on for this
// browser until ?rec=0. A small badge shows it on every screen, so a missing recording is seen before the call.
const q = (/[?&]rec=([01])/.exec(location.href) || [])[1] || null; // also "?engine=live?rec=1" (a second "?", 15 Dec)
const stored = () => { try { if (q === "1") localStorage.setItem("fh-rec", "1"); if (q === "0") localStorage.removeItem("fh-rec"); return localStorage.getItem("fh-rec") === "1"; } catch { return q === "1"; } };
export const REC = (q === "1" || (q !== "0" && stored())) && typeof MediaRecorder !== "undefined";
if (q) stored();

/** The badge: "REC ready" before a call, "REC ●" while recording, red if the recorder failed. */
export function badge(text, bad = false) {
  if (!REC) return;
  let b = document.getElementById("recBadge");
  if (!b) {
    b = document.createElement("div");
    b.id = "recBadge";
    b.style.cssText = "position:fixed;left:8px;bottom:8px;z-index:98;padding:3px 8px;border-radius:8px;font:600 11px system-ui;color:#fff;pointer-events:none";
    document.body.appendChild(b);
  }
  b.textContent = text;
  b.style.background = bad ? "#c62828" : "rgba(0,0,0,.55)";
}
if (REC) badge("REC ready");

export function makeRec(ctx) {
  const dest = ctx.createMediaStreamDestination();
  const merge = ctx.createChannelMerger(2);
  merge.connect(dest);
  const agentIn = ctx.createGain(), micIn = ctx.createGain();
  agentIn.connect(merge, 0, 0);
  micIn.connect(merge, 0, 1);
  const type = ["audio/mp4", "audio/webm;codecs=opus", "audio/webm"].find((t) => MediaRecorder.isTypeSupported?.(t)) || "";
  const rec = new MediaRecorder(dest.stream, { ...(type ? { mimeType: type } : {}), audioBitsPerSecond: 128000 });
  const chunks = [];
  rec.ondataavailable = (e) => { if (e.data?.size) chunks.push(e.data); };
  let t0 = 0, done = null;
  return {
    agentIn,
    mic(stream) { ctx.createMediaStreamSource(stream).connect(micIn); },
    start() { rec.start(1000); t0 = Date.now(); return t0; },
    /** Stops once; resolves { blob, t0, ext }. Call before the audio context closes. */
    stop() {
      done ??= new Promise((ok) => {
        const out = () => { const mt = rec.mimeType || type || "audio/mp4"; ok({ blob: new Blob(chunks, { type: mt }), t0, ext: /mp4/.test(mt) ? "m4a" : "webm" }); };
        if (rec.state === "inactive") return out();
        rec.onstop = out;
        try { rec.requestData(); } catch {}
        rec.stop();
      });
      return done;
    },
  };
}

/** A fixed button that saves the recording (a tap: iOS asks where to save). */
export function offer(p, name) {
  p.then(({ blob, ext }) => {
    if (!blob.size) return;
    document.getElementById("recSave")?.remove();
    const a = document.createElement("a");
    a.id = "recSave";
    a.href = URL.createObjectURL(blob);
    a.download = `${name}.${ext}`;
    a.textContent = `⬇ ${name}.${ext} (${Math.round(blob.size / 1024)} KB)`;
    a.style.cssText = "position:fixed;left:12px;right:12px;bottom:12px;z-index:99;padding:14px;border-radius:12px;background:#111;color:#fff;font:600 15px system-ui;text-align:center;text-decoration:none";
    document.body.appendChild(a);
  });
}
