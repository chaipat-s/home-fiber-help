// Engine L: the page talks to Gemini 4 Live directly (one WebSocket: mic audio up, Thai voice down).
// Eyes: the same background vision read as engine W (Sonnet via the frame bursts); each time the
// reading changes the page sends a [CAMERA] note, so Live speaks up unasked. No video goes to Live:
// its own reading of tiny router lights was wrong in the 12 Dec phone test. The token comes from the public Function live-token (it locks the
// prompt, tools and voice; the key never reaches the browser). Tool calls go to the public Function
// guest-tool, which runs the same code as engine W, and the result goes back to Gemini.
const BAD_HOLD_MS = 3000; // a bad picture (hand in the way) must last this long before a note

const b64 = (bytes) => {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
};
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

/** Loads a public script Function and returns what it set on window (cross-origin read). */
function script(url, get, ms = 12000) {
  return new Promise((done) => {
    const tag = document.createElement("script");
    const end = (v) => { clearTimeout(timer); tag.remove(); done(v ?? null); };
    const timer = setTimeout(() => end(null), ms);
    tag.onload = () => end(get());
    tag.onerror = () => end(null);
    tag.src = url;
    document.head.appendChild(tag);
  });
}

/**
 * Starts a Live session for this call. Resolves after Gemini accepted the setup.
 * opts: fnBase, call {id, secret}, ctx {mic, play} (made in the tap),
 * isMuted(), onCaption(role, text), onLost(), onError(kind)
 */
export async function startLive(opts) {
  const { fnBase, call, ctx } = opts;
  const q = `call_id=${call.id}&secret=${call.secret}`;
  let ws = null, stopped = false, handle = "", micStream = null, micNode = null;
  let playAt = 0, sources = [], meText = "", agentText = "";
  let talking = false, pending = "", sentKey = "", badSince = 0;

  async function token() {
    const r = await script(`${fnBase}/live-token?${q}&t=${Date.now()}`, () => window.__fvLive);
    if (!r?.token) throw new Error(r?.error || "token");
    return r;
  }

  function play(data) {
    const pcm = new Int16Array(unb64(data).buffer);
    const f = new Float32Array(pcm.length);
    for (let i = 0; i < pcm.length; i++) f[i] = pcm[i] / 0x8000;
    const buf = ctx.play.createBuffer(1, f.length, 24000);
    buf.copyToChannel(f, 0);
    const src = ctx.play.createBufferSource();
    src.buffer = buf;
    src.connect(ctx.play.destination);
    const at = Math.max(ctx.play.currentTime + 0.02, playAt);
    src.start(at);
    playAt = at + buf.duration;
    sources.push(src);
    src.onended = () => { sources = sources.filter((s) => s !== src); };
  }
  function hush() {
    sources.forEach((s) => { try { s.stop(); } catch {} });
    sources = [];
    playAt = 0;
  }

  async function tools(calls) {
    const res = await Promise.all(calls.map(async (fc) => {
      const id = String(fc.id || Math.random().toString(36).slice(2)).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 60);
      const args = encodeURIComponent(JSON.stringify(fc.args || {}));
      const out = await script(`${fnBase}/guest-tool?${q}&id=${id}&name=${encodeURIComponent(fc.name)}&args=${args}&t=${Date.now()}`, () => window.__fvTool?.[id], 20000);
      return { id: fc.id, name: fc.name, response: out ?? { error: "no_reply" } };
    }));
    send({ toolResponse: { functionResponses: res } });
  }

  const send = (m) => { if (ws?.readyState === 1) ws.send(JSON.stringify(m)); };

  async function onMessage(ev) {
    const m = JSON.parse(typeof ev.data === "string" ? ev.data : await ev.data.text());
    if (m.sessionResumptionUpdate?.newHandle) handle = m.sessionResumptionUpdate.newHandle;
    if (m.toolCall?.functionCalls?.length) tools(m.toolCall.functionCalls);
    if (m.goAway) reconnect();
    const sc = m.serverContent;
    if (!sc) return;
    if (sc.interrupted) hush();
    for (const p of sc.modelTurn?.parts ?? []) if (p.inlineData?.data) { talking = true; play(p.inlineData.data); }
    if (sc.inputTranscription?.text) { meText += sc.inputTranscription.text; opts.onCaption("user", meText.trim()); }
    if (sc.outputTranscription?.text) { agentText += sc.outputTranscription.text; opts.onCaption("assistant", agentText.trim()); }
    if (sc.turnComplete || sc.interrupted) { meText = ""; agentText = ""; talking = false; flush(); }
  }

  function open(tok, resume) {
    return new Promise((ok, bad) => {
      const s = new WebSocket(`${tok.url}?access_token=${encodeURIComponent(tok.token)}`);
      let ready = false;
      const timer = setTimeout(() => { if (!ready) { s.close(); bad(new Error("setup_timeout")); } }, 12000);
      s.onopen = () => s.send(JSON.stringify({ setup: resume ? { sessionResumption: { handle: resume } } : {} }));
      s.onmessage = async (ev) => {
        if (!ready) {
          const m = JSON.parse(typeof ev.data === "string" ? ev.data : await ev.data.text());
          if (m.setupComplete) { ready = true; clearTimeout(timer); ws = s; s.onmessage = onMessage; ok(); }
          return;
        }
      };
      s.onerror = () => { if (!ready) { clearTimeout(timer); bad(new Error("ws")); } };
      s.onclose = () => { if (ready && ws === s && !stopped) reconnect(); };
    });
  }

  let reconnecting = false;
  async function reconnect() {
    if (reconnecting || stopped) return;
    reconnecting = true;
    const old = ws;
    try {
      await open(await token(), handle);
      try { old?.close(); } catch {}
    } catch {
      if (!stopped) opts.onLost();
    } finally {
      reconnecting = false;
    }
  }

  // 1. Token and session (the setup itself is locked in the token).
  await open(await token(), "");

  // 2. Mic up (16 kHz PCM16 in 100 ms chunks).
  micStream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } })
    .catch(() => { throw new Error("permission_denied"); });
  await ctx.mic.audioWorklet.addModule(new URL("./worklets/live-mic.js", document.baseURI).href);
  micNode = new AudioWorkletNode(ctx.mic, "live-mic");
  micNode.port.onmessage = (e) => {
    if (!opts.isMuted()) send({ realtimeInput: { audio: { data: b64(new Uint8Array(e.data.buffer)), mimeType: "audio/pcm;rate=16000" } } });
  };
  ctx.mic.createMediaStreamSource(micStream).connect(micNode);

  // 3. Live speaks only when spoken to: open with the call-start instruction.
  send({ clientContent: { turns: [{ role: "user", parts: [{ text: "(ลูกค้าเพิ่งเปิดวิดีโอคอล เริ่มตามขั้นตอนที่ 1)" }] }], turnComplete: true } });

  // Camera notes: one per change of what matters. During start-up only its start and end count (LOS
  // blinks, so the raw reading flips every few seconds). A note waits until Live finishes speaking.
  function flush() {
    if (!pending || talking) return;
    send({ clientContent: { turns: [{ role: "user", parts: [{ text: pending }] }], turnComplete: true } });
    pending = "";
  }

  return {
    /** Called with each guest-state poll; sends a [CAMERA] note when the reading changed. */
    camera(state) {
      const s = state?.seen;
      if (!s?.quality) return;
      const bad = s.quality !== "ok";
      const key = bad ? `q:${s.quality}` : s.starting_up ? "starting_up" : JSON.stringify([s.diagnosis, s.lights]);
      if (key === sentKey) { badSince = 0; return; }
      if (bad) {
        badSince ||= Date.now();
        if (Date.now() - badSince < BAD_HOLD_MS) return;
      }
      badSince = 0;
      sentKey = key;
      const card = state.card ? { title: state.card.title, text: state.card.text, done: Boolean(state.card.done) } : null;
      const { frame_ts, ...note } = s;
      pending = `[CAMERA] ${JSON.stringify({ ...note, step_card: card })}`;
      flush();
    },
    stop() {
      stopped = true;
      hush();
      try { ws?.close(); } catch {}
      micNode?.disconnect();
      micStream?.getTracks().forEach((tr) => tr.stop());
    },
  };
}
