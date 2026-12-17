// Engine L: the page talks to Gemini 4 Live directly (one WebSocket: mic audio up, Thai voice down).
// Eyes: the same background vision read as engine W (Sonnet via the frame bursts); each time the
// reading changes the page sends a [CAMERA] note, so Live speaks up unasked. No video goes to Live:
// its own reading of tiny router lights was wrong in the 12 Dec phone test. The token comes from the public Function live-token (it locks the
// prompt, tools and voice; the key never reaches the browser). Tool calls go to the public Function
// guest-tool, which runs the same code as engine W, and the result goes back to Gemini.
import { makeGuard, stripLeaks, runaway, RUNAWAY_NOTE } from "./guards.js";

const HOLD_SPEECH_MS = 1500; // no note while the customer is talking (last transcript chunk this recent, F8)

const b64 = (bytes) => {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
};
// Live's transcript sometimes carries control tags (e.g. "<action>", seen 13 Dec): never show them.
const clean = (t) => stripLeaks(t).replace(/<[^>]*>?/g, "").replace(/\[[^\]]*\]?/g, "").replace(/[\s_|]+$/g, "").replace(/\s+/g, " ").trim(); // also "[calls check_line]" (14 Dec probe)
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
 * isMuted(), onCaption(role, text), onLost(), onSpeech() (the customer started talking)
 */
export async function startLive(opts) {
  const { fnBase, call, ctx } = opts;
  const q = `call_id=${call.id}&secret=${call.secret}`;
  let turns = 0; // Fah's completed turns (whenQuiet)
  let lastFah = ""; // Fah's last completed turn (did she already say goodbye?)
  const said = []; // last turns of both sides: a fresh session after a dropped one carries on from them (14 Dec)
  let ws = null, stopped = false, handle = "", micStream = null, micNode = null;
  let playAt = 0, sources = [], meText = "", agentText = "", cutTurn = false;
  let pendingKey = "", audioOn = false, talkAt = 0, talking = false, pending = "", sentKey = "", heardAt = 0, toolsBusy = 0, lastState = null;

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
    if (opts.recIn) src.connect(opts.recIn); // ?rec=1 (rec.js)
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
    toolsBusy++;
    try { await runTools(calls); } finally { toolsBusy--; flush(); }
  }
  async function runTools(calls) {
    const res = await Promise.all(calls.map(async (fc) => {
      const id = String(fc.id || Math.random().toString(36).slice(2)).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 60);
      const args = encodeURIComponent(JSON.stringify(fc.args || {}));
      const out = await script(`${fnBase}/guest-tool?${q}&id=${id}&name=${encodeURIComponent(fc.name)}&args=${args}&t=${Date.now()}`, () => window.__fvTool?.[id], 20000);
      const r = out ?? { error: "no_reply" };
      opts.onEvent?.("toolres", { name: fc.name, err: String(r.error || ""), slots: r.slots?.length ?? null, ok: Boolean(r.ok) });
      guard.toolDone(fc.name, r);
      return { id: fc.id, name: fc.name, response: r };
    }));
    // end_call after the goodbye: no result back, so Live has nothing to answer (14 Dec probes: a second
    // goodbye, once "(ไม่ตอบกลับ)" read aloud). The page hangs up when her audio has played out (whenQuiet).
    const bye = /สวัสดีค่ะ|ขอบคุณที่ใช้บริการ|goodbye|bye/i.test(`${lastFah} ${agentText}`);
    const out = res.filter((r) => !(r.name === "end_call" && r.response?.ok && bye));
    if (out.length < res.length) opts.onEvent?.("quiet_end");
    if (!out.length) return;
    send({ toolResponse: { functionResponses: out } });
    talking = true; talkAt = Date.now(); // Live answers the tool result next: hold camera notes until that turn completes (F8)
  }

  const send = (m) => { if (ws?.readyState !== 1) return false; ws.send(JSON.stringify(m)); return true; };

  /** One tool run by the page itself (guard, tap): its reply does not go to Live. */
  const runTool = async (name, args) => {
    const id = `pg${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const r = await script(`${fnBase}/guest-tool?${q}&id=${id}&name=${name}&args=${encodeURIComponent(JSON.stringify(args))}&t=${Date.now()}`, () => window.__fvTool?.[id], 20000);
    opts.onEvent?.("pagetool", { name, ok: Boolean(r?.ok), err: String(r?.error || "") });
    return r ?? { error: "no_reply" };
  };
  const guard = makeGuard({
    tool: runTool,
    send: (text, complete) => { send({ clientContent: { turns: [{ role: "user", parts: [{ text }] }], turnComplete: complete } }); if (complete) { talking = true; talkAt = Date.now(); } },
    state: () => lastState,
    // Her current turn is over: not talking and her audio played out (at most 8 s).
    quiet: () => new Promise((done) => { const t0 = Date.now(); const tick = () => ((!talking && ctx.play.currentTime >= playAt) || Date.now() - t0 > 8000 ? done() : setTimeout(tick, 200)); setTimeout(tick, 300); }),
    log: (k, d) => opts.onEvent?.(k, d),
  });

  async function onMessage(ev) {
    const m = JSON.parse(typeof ev.data === "string" ? ev.data : await ev.data.text());
    if (m.sessionResumptionUpdate?.newHandle) handle = m.sessionResumptionUpdate.newHandle;
    if (m.toolCall?.functionCalls?.length) { m.toolCall.functionCalls.forEach((fc) => { opts.onEvent?.("tool", { name: fc.name }); guard.toolCall(fc.name); }); tools(m.toolCall.functionCalls); }
    if (m.goAway) reconnect();
    const sc = m.serverContent;
    if (!sc) return;
    if (sc.interrupted) hush();
    for (const p of sc.modelTurn?.parts ?? []) if (p.inlineData?.data && !cutTurn) {
      if (!audioOn) { audioOn = true; opts.onEvent?.("audio"); }
      talking = true; talkAt = Date.now(); play(p.inlineData.data);
    }
    if (sc.inputTranscription?.text) {
      if (!meText) opts.onSpeech?.();
      heardAt = Date.now();
      meText += sc.inputTranscription.text;
      guard.heard(meText);
      opts.onCaption("user", meText.trim());
    }
    if (sc.outputTranscription?.text && !cutTurn) {
      agentText += sc.outputTranscription.text;
      // Runaway guard (17 Dec probe): cut her audio at once and steer her back (a new turn interrupts Live).
      if (runaway(agentText)) { cutTurn = true; hush(); opts.onEvent?.("runaway", { n: agentText.length }); send({ clientContent: { turns: [{ role: "user", parts: [{ text: RUNAWAY_NOTE }] }], turnComplete: true } }); }
      else { const c = clean(agentText); if (c) opts.onCaption("assistant", c); }
    }
    if (sc.turnComplete || sc.interrupted) {
      // Test log (rehearsal review): what each side said in this turn.
      if (meText.trim()) { opts.onEvent?.("cust", { text: meText.trim() }); said.push(`ลูกค้า: ${meText.trim().slice(0, 200)}`); }
      if (clean(agentText)) lastFah = clean(agentText);
      if (clean(agentText)) { opts.onEvent?.("fah", { text: clean(agentText), cut: Boolean(sc.interrupted), tags: /<[^>]*>/.test(agentText) }); said.push(`ผู้ช่วย: ${clean(agentText).slice(0, 240)}`); }
      while (said.length > 14) said.shift();
      // Page guard (17 Dec): book what she claimed, correct a false "booked", hang up after her goodbye.
      if (agentText && !cutTurn) guard.turn(agentText, meText);
      if (agentText) turns++;
      meText = ""; agentText = ""; cutTurn = false; talking = false; audioOn = false; flush(); }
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
      // Closed before setup (e.g. a resume handle the server no longer knows): fail now, not after 12 s.
      s.onclose = (e) => {
        if (!ready) { clearTimeout(timer); bad(new Error("closed")); return; }
        if (ws === s && !stopped) { opts.onEvent?.("closed", { code: e.code, reason: String(e.reason || "").slice(0, 120) }); reconnect(); }
      };
    });
  }

  let reconnecting = false;
  async function reconnect() {
    if (reconnecting || stopped) return;
    reconnecting = true;
    const old = ws;
    try {
      // Resume with the handle; if the server no longer knows it (seen 13 Dec: the socket closed by
      // itself at 8.5 min and the handle was "not found or expired"), start a fresh session (L5).
      let resumed = false;
      if (handle) {
        try { await open(await token(), handle); resumed = true; } catch { handle = ""; }
      }
      if (!resumed) await open(await token(), "");
      opts.onEvent?.("reconnect", { resumed });
      try { old?.close(); } catch {}
      if (!resumed) {
        // A new session knows nothing (R12): tell it what is on screen, and resend the camera note.
        const st = lastState || {};
        const screen = st.booked ? { booked: { label: st.booked.label, tech_name: st.booked.tech_name } }
          : st.slots?.length ? { slots: st.slots.map((x) => ({ id: x.id, label: x.label })) } : {};
        const past = said.length ? ` [TRANSCRIPT] ${said.join(" | ")}` : "";
        send({ clientContent: { turns: [{ role: "user", parts: [{ text: `(สายเชื่อมต่อใหม่ ไม่ต้องทักทายซ้ำ ทำต่อจากเดิม) [SCREEN] ${JSON.stringify(screen)}${past}` }] }], turnComplete: true } });
        talking = true; talkAt = Date.now(); // its reply comes first; the camera note follows on turnComplete
        sentKey = "";
        if (lastState) api.camera(lastState);
      }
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
  opts.onMic?.(micStream);
  micNode = new AudioWorkletNode(ctx.mic, "live-mic");
  micNode.port.onmessage = (e) => {
    if (!opts.isMuted()) send({ realtimeInput: { audio: { data: b64(new Uint8Array(e.data.buffer)), mimeType: "audio/pcm;rate=16000" } } });
  };
  ctx.mic.createMediaStreamSource(micStream).connect(micNode);

  // 3. Live speaks only when spoken to: open with the call-start instruction.
  send({ clientContent: { turns: [{ role: "user", parts: [{ text: "(ลูกค้าเพิ่งเปิดวิดีโอคอล เริ่มตามขั้นตอนที่ 1)" }] }], turnComplete: true } });
  talking = true; talkAt = Date.now(); // the greeting comes first; camera notes wait for its turnComplete

  // Camera notes: one per change of what matters. During start-up only its start and end count (LOS
  // blinks, so the raw reading flips every few seconds). A note waits until Live finishes speaking.
  function flush() {
    // A turn that never completes (no reply after a tool result) must not hold notes forever.
    if (talking && Date.now() - talkAt > 10000) talking = false;
    if (!pending || talking || toolsBusy || reconnecting || Date.now() - heardAt < HOLD_SPEECH_MS) return;
    // Socket down (reconnecting): keep the note; the hold timer sends it once the session is back (L5).
    if (!send({ clientContent: { turns: [{ role: "user", parts: [{ text: pending }] }], turnComplete: true } })) return;
    opts.onEvent?.("note", { key: pendingKey, age: lastState?.seen?.age_s ?? null });
    pending = "";
  }

  const holdTimer = setInterval(flush, 300); // a held note goes out once the hold ends

  const api = {
    /** Called with each guest-state poll; sends a [CAMERA] note when the server's change key moves.
     * The key (F6) is quality + diagnosis + start-up; the server already holds a bad picture for
     * 2.5 s and a quick flip back for 6 s. */
    camera(state) {
      if (!state) return;
      lastState = state;
      const s = state?.seen;
      if (!s?.quality || !s.key || s.key === sentKey) return;
      sentKey = s.key;
      pendingKey = s.key;
      const card = state.card ? { title: state.card.title, text: state.card.text, done: Boolean(state.card.done) } : null;
      const { key, seq, ok_lights, ok_device, ...note } = s; // ok_*: the light strip's copy, not for Live
      pending = `[CAMERA] ${JSON.stringify({ ...note, step_card: card })}`;
      flush();
    },
    /** U5: the customer tapped a time. Books it through the same tool as a spoken pick, then tells
     * Live, so Fah confirms it (and does not book again: the tool would answer already_booked). */
    async pick(slot) {
      toolsBusy++;
      try {
        const id = `tap${Date.now().toString(36)}`;
        const args = encodeURIComponent(JSON.stringify({ slot_id: slot.id }));
        const r = await script(`${fnBase}/guest-tool?${q}&id=${id}&name=book_technician&args=${args}&t=${Date.now()}`, () => window.__fvTool?.[id], 20000);
        opts.onEvent?.("tap", { ok: Boolean(r?.ok), err: String(r?.error || "") });
        guard.toolDone("book_technician", r);
        const text = r?.ok
          ? `(ลูกค้าแตะเลือกเวลานัดบนหน้าจอ ระบบนัดช่างให้แล้ว ไม่ต้องเรียก book_technician อีก) [BOOKED] ${JSON.stringify({ slot: r.slot, tech_name: r.tech_name, sms: r.sms })}`
          : `(ลูกค้าแตะเลือก "${slot.label}" บนหน้าจอ แต่นัดไม่สำเร็จ) [TOOL] ${JSON.stringify(r ?? { error: "no_reply" })}`;
        send({ clientContent: { turns: [{ role: "user", parts: [{ text }] }], turnComplete: true } });
        talking = true; talkAt = Date.now();
        return r;
      } finally { toolsBusy--; }
    },
    /** Resolves once Fah has finished her turn and its audio has played out (or after `max` ms). */
    whenQuiet(max = 12000) {
      const t0 = Date.now(), n = turns;
      return new Promise((done) => {
        const tick = () => {
          const playing = ctx.play.currentTime < playAt;
          // Her goodbye often comes after end_call: wait for that turn, or 5 s of silence if it came first.
          if ((!talking && !playing && (turns > n || Date.now() - t0 > 5000)) || Date.now() - t0 > max) return done();
          setTimeout(tick, 200);
        };
        tick();
      });
    },
    stop() {
      stopped = true;
      clearInterval(holdTimer);
      hush();
      try { ws?.close(); } catch {}
      micNode?.disconnect();
      micStream?.getTracks().forEach((tr) => tr.stop());
    },
  };
  return api;
}
