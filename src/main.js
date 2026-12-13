// Customer camera page: Thai voice with the Wonderful agent (Chat SDK browser voice) while the
// back camera streams frames the agent looks at. The API is another origin, so the page writes
// with form POSTs in no-cors mode (fire and forget) and reads its call state through a <script>
// tag. Every request carries this call's own id and secret, made here.
import { createWonderful } from "@wonderful/web";
import config from "../config.json";
import { T } from "./i18n.js";
import { startLive } from "./live/live.js";

const $ = (id) => document.getElementById(id);
const app = $("app");
const video = $("video");

const rnd = (n) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => b.toString(16).padStart(2, "0")).join("");
const post = (fields) =>
  fetch(`${config.fn_base}/guest`, {
    method: "POST",
    mode: "no-cors",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields),
    keepalive: !fields.jpeg,
  }).catch(() => undefined);

/** This call's state from the public script Function (window.__fvState), or null after 2.5 s. */
function readState(callId, secret) {
  return new Promise((done) => {
    const tag = document.createElement("script");
    const finish = (v) => {
      clearTimeout(timer);
      tag.remove();
      done(v ?? null);
    };
    const timer = setTimeout(() => finish(null), 2500);
    window.__fvState = undefined;
    tag.onload = () => finish(window.__fvState);
    tag.onerror = () => finish(null);
    tag.src = `${config.fn_base}/guest-state?call_id=${callId}&secret=${secret}&t=${Date.now()}`;
    document.head.appendChild(tag);
  });
}

// Frame gate: send a burst when the picture changed inside the framing band (around the on-screen
// guide, where the router lights are: one cell is enough, a single LED), or every 2 s (F1).
// A burst is 2 frames 300 ms apart, so a blinking light shows (L2); its last frame asks the server to
// read the lights in the background. Frames are cropped to the band (L1) and sent without waiting
// for the upload, so the read starts ~0.3 s + one upload after the change.
const GW = 48, GH = 34, CELL = 32, MEAN = 2.5, KEEPALIVE_MS = 2000, MAX_SIDE = 960, QUALITY = 0.72;
const BURST_GAP_MS = 300, GATE_MS = 300, MAX_UPLOADS = 2;
const big = document.createElement("canvas");
const small = Object.assign(document.createElement("canvas"), { width: GW, height: GH });
let lastGrid = null, lastAt = 0, seq = 0, wantBurst = false;

/** The framing band in video pixels: the full video width, from 0.4 guide heights above the guide
 * box (as drawn, or its CSS default) to 0.75 below it (the lights sit at the router's front edge,
 * often under the guide), mapped through object-fit: cover. Used for the gate and the sent crop.
 * Mirrored in scripts/crop.py for the benches. */
function band(w, h) {
  const vw = innerWidth, vh = innerHeight;
  const r = $("guide").getBoundingClientRect();
  const bw = r.width || Math.min(vw * 0.72, 300), bh = r.height || bw / 1.4;
  const by = r.width ? r.top : vh * 0.16;
  const sc = Math.max(vw / w, vh / h), oy = (vh - h * sc) / 2;
  const y0 = Math.max(0, (by - bh * 0.4 - oy) / sc), y1 = Math.min(h, (by + bh * 1.75 - oy) / sc);
  return y1 - y0 > 16 ? [0, Math.round(y0), w, Math.round(y1 - y0)] : [0, 0, w, h];
}

function grab(force = false) {
  const w = video.videoWidth, h = video.videoHeight;
  if (!w || !h) return null;
  const b = band(w, h);
  const g = small.getContext("2d", { willReadFrequently: true });
  g.drawImage(video, ...b, 0, 0, GW, GH);
  const grid = g.getImageData(0, 0, GW, GH).data;
  let changed = true, diff = 255;
  if (lastGrid) {
    let sum = 0, cell = false;
    for (let i = 0; i < grid.length; i += 4) {
      let m = 0;
      for (let k = 0; k < 3; k++) {
        const d = Math.abs(grid[i + k] - lastGrid[i + k]);
        sum += d;
        if (d > m) m = d;
      }
      if (m >= CELL) cell = true;
    }
    diff = sum / ((grid.length / 4) * 3);
    changed = cell || diff >= MEAN;
  }
  const now = Date.now();
  if (!force && !changed && now - lastAt < KEEPALIVE_MS) return null;
  lastGrid = new Uint8ClampedArray(grid);
  lastAt = now;
  const s = Math.min(1, MAX_SIDE / Math.max(b[2], b[3]));
  big.width = Math.round(b[2] * s);
  big.height = Math.round(b[3] * s);
  big.getContext("2d").drawImage(video, ...b, 0, 0, big.width, big.height);
  let jpeg = big.toDataURL("image/jpeg", QUALITY).split(",")[1];
  if (jpeg.length > 280000) jpeg = big.toDataURL("image/jpeg", 0.55).split(",")[1]; // the server takes up to 300k chars
  return { jpeg, diff: Math.round(diff * 10) / 10, seq: seq++ };
}

let client = null, session = null, voice = null, stream = null, wakeLock = null;
let call = null; // { id, secret }
let timers = [], stops = [], muted = false, endingTimer = 0, lastBooked = null, lastState = null, polling = false;
let gen = 0; // bumps on cancel/teardown so a stale start() stops at its next await

// Test timeline (scripts/call-log.py): what the page saw and when Fah spoke, sent every 2 s in one
// form post at a time. No transcripts or images.
let evq = [], evBusy = false, lastKey = "";
const ev = (k, extra = {}) => { if (call) evq.push({ t: Date.now(), k, ...extra }); };
async function flushEv(c) {
  if (evBusy || !evq.length || !c) return;
  evBusy = true;
  const batch = evq.splice(0, 50);
  try { await post({ op: "log", call_id: c.id, secret: c.secret, ev: JSON.stringify(batch), sent: String(Date.now()) }); } finally { evBusy = false; }
}

// ---------- engine ----------
// W = Wonderful agent + frames, wlive = Wonderful agent with Gemini 4 Live voice, live = Gemini 4 Live
// direct (engine L). The presenter picks it in the App; ?engine=w|wlive|live overrides for a test.
const ENGINE_ALIAS = { w: "wonderful", wonderful: "wonderful", wl: "wlive", wlive: "wlive", l: "live", live: "live" };
const urlEngine = ENGINE_ALIAS[new URLSearchParams(location.search).get("engine") || ""] || "";
// The server picks the engine from the presenter's setting at call start; the page uses the engine
// the server confirms (13 Dec: a slow engine lookup on 4G fell back to W). Default L.
let engine = urlEngine || "live";
let live = null, liveCtx = null;

// ---------- language ----------
let lang = "th";
try { lang = localStorage.getItem("fh-lang") === "en" ? "en" : "th"; } catch {}
const t = () => T[lang];
/** Server text: the English field when the switch is EN and the server sent one, else Thai. */
const pickEn = (o, th, en) => (lang === "en" && o?.[en]) || o?.[th] || "";
let failKind = "";
function setLang(l) {
  lang = l;
  document.documentElement.lang = l;
  document.querySelectorAll("[data-t]").forEach((el) => { const v = t()[el.dataset.t]; if (typeof v === "string") el.textContent = v; });
  document.querySelectorAll("[data-lang]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.lang === l)));
  $("hang").setAttribute("aria-label", t().hang);
  $("mute").setAttribute("aria-label", muted ? t().unmute : t().mute);
  if (failKind) showError(failKind);
  if (app.dataset.state === "ended") renderEnded(lastEndSummary);
  if (lastState) render(lastState);
  try { localStorage.setItem("fh-lang", l); } catch {}
}

function show(state) {
  app.dataset.state = state;
}

function caption(role, text) {
  const el = role === "user" ? $("capMe") : $("capAgent");
  el.replaceChildren(Object.assign(document.createElement("small"), { textContent: role === "user" ? t().you : t().agent }), document.createTextNode(text));
  el.hidden = false;
}

function render(s) {
  if (!s) return;
  lastState = s;
  if (s.seen?.key && s.seen.key !== lastKey) { lastKey = s.seen.key; ev("key", { key: lastKey }); }
  const card = s.card, slots = s.slots, booked = s.booked;
  const seen = lang === "en" && s.seen?.sees_en ? s.seen.sees_en : s.seen?.sees_th;
  $("seen").hidden = !seen;
  $("seenText").textContent = seen || "";
  $("booked").hidden = !booked;
  $("slots").hidden = !(slots?.length && !booked);
  $("card").hidden = !(card && !booked && !slots?.length);
  $("guide").hidden = Boolean(booked || slots?.length || (card && !card.step));
  if (booked) {
    $("bookedLabel").textContent = pickEn(booked, "label", "label_en");
    $("bookedTech").textContent = `${booked.tech_name} · ${t().smsSent}`;
    lastBooked = booked;
  } else if (slots?.length) {
    $("chips").replaceChildren(...slots.map((x) => Object.assign(document.createElement("div"), { className: "fh-chip", textContent: pickEn(x, "label", "label_en") })));
  } else if (card) {
    const kind = card.done ? "ok" : card.step ? "step" : "";
    $("card").className = `fh-sheet${kind ? ` fh-${kind}` : ""}`;
    $("cardIcon").setAttribute("href", card.done ? "#i-check" : card.step ? "#i-wrench" : "#i-alert");
    $("cardStep").textContent = card.done ? t().done : card.step ? t().step(card.step, card.total) : t().advice;
    $("cardTitle").textContent = pickEn(card, "title", "title_en");
    $("cardText").textContent = pickEn(card, "text", "text_en");
  }
  // The agent ended the call (end_call): hang up after its goodbye.
  // Engine L: wait until Fah's goodbye has played out (13 Dec: it was cut off), else 4.5 s.
  if (s.ended && !endingTimer) {
    if (live) { endingTimer = -1; const c = call; live.whenQuiet().then(() => { if (call === c) finish(s.ended.summary); }); }
    else endingTimer = setTimeout(() => finish(s.ended.summary), 4500);
  }
}

function teardown() {
  gen++;
  timers.forEach(clearInterval);
  timers = [];
  stops.forEach((f) => f());
  stops = [];
  clearTimeout(endingTimer);
  endingTimer = 0;
  voice?.close();
  voice = null;
  live?.stop();
  live = null;
  liveCtx?.mic.close().catch(() => {});
  liveCtx = null;
  session?.close().catch(() => {});
  session = null;
  stream?.getTracks().forEach((tr) => tr.stop());
  stream = null;
  video.srcObject = null;
  wakeLock?.release().catch(() => {});
  wakeLock = null;
  if (call) { flushEv(call); post({ op: "end", call_id: call.id, secret: call.secret }); }
  evq = []; lastKey = "";
  call = null;
  $("watch").classList.remove("reading");
}

let lastEndSummary = "";
function renderEnded(summary) {
  lastEndSummary = summary || "";
  const b = lastBooked;
  $("endLead").textContent = summary || (b ? t().bookedFor(pickEn(b, "label", "label_en")) : t().thanks);
  $("endSum").hidden = !b;
  if (b) $("endTech").textContent = t().sumTech(b.tech_name);
}

function finish(summary) {
  teardown();
  failKind = "";
  renderEnded(summary);
  show("ended");
}

function showError(kind) {
  const [h, p, tips] = t().err[kind];
  $("errH").textContent = h;
  $("errP").textContent = p;
  $("errIcon").className = `fh-ring ${kind === "cam" || kind === "mic" ? "bad" : "warn"}`;
  $("errUse").setAttribute("href", { cam: "#i-videooff", mic: "#i-micoff", net: "#i-wifioff", hidden: "#i-phone" }[kind]);
  $("errTips").replaceChildren(...tips.map(([a, b]) => {
    const d = document.createElement("div");
    d.append(Object.assign(document.createElement("b"), { textContent: a }), Object.assign(document.createElement("span"), { textContent: b }));
    return d;
  }));
}

function fail(kind) {
  teardown();
  failKind = kind;
  showError(kind);
  show("failed");
}

function cancel() {
  teardown();
  failKind = "";
  show("idle");
}

async function start() {
  const my = ++gen;
  let eng = engine;
  // iOS only lets audio start inside the tap: make engine L's audio context now, before any await
  // (closed below if the server picks another engine).
  {
    const ac = new AudioContext();
    ac.resume().catch(() => {});
    liveCtx = { mic: ac, play: ac };
  }
  const stale = () => my !== gen;
  failKind = "";
  lastBooked = null;
  lastState = null;
  muted = false;
  $("mute").setAttribute("aria-pressed", "false");
  $("muteIcon").setAttribute("href", "#i-mic");
  ["capMe", "capAgent", "card", "slots", "booked", "seen"].forEach((id) => ($(id).hidden = true));
  $("guide").hidden = false;
  show("perm");
  let cam;
  try {
    cam = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: "environment" }, width: { ideal: 1920 }, height: { ideal: 1080 } },
    });
  } catch {
    if (!stale()) fail("cam");
    return;
  }
  if (stale()) return cam.getTracks().forEach((tr) => tr.stop());
  stream = cam;
  video.srcObject = stream;
  show("connecting");
  await video.play().catch(() => {});
  const lock = (await navigator.wakeLock?.request("screen").catch(() => null)) ?? null;
  if (stale()) return lock?.release().catch(() => {});
  wakeLock = lock;

  call = { id: crypto.randomUUID(), secret: rnd(16) };
  const c = call;
  await post({ op: "start", call_id: c.id, secret: c.secret, ...(urlEngine ? { engine: urlEngine } : {}) });
  if (stale()) return;
  // The start post is no-cors (its reply is unreadable): confirm the call exists, else the agent
  // would run blind (R10).
  let confirmed = false;
  for (let i = 0; i < 3 && !confirmed; i++) {
    if (i) await new Promise((r) => setTimeout(r, 1000));
    const st = await readState(c.id, c.secret);
    if (stale()) return;
    confirmed = st?.status === "live";
    if (confirmed && ENGINE_ALIAS[st.engine]) eng = engine = ENGINE_ALIAS[st.engine];
  }
  if (!confirmed) return fail("net");
  if (eng !== "live") { liveCtx?.mic.close().catch(() => {}); liveCtx = null; }
  lastGrid = null;
  seq = 0;
  // Frames from now on, so the agent can look from its first turn.
  let busy = false, uploads = 0, reads = 0;
  const watchUi = () => $("watch").classList.toggle("reading", busy || reads > 0);
  const send = (f, last) => {
    if (!last) uploads++; else reads++;
    return post({ op: "frame", call_id: c.id, secret: c.secret, seq: String(f.seq), diff: String(f.diff), jpeg: f.jpeg, ...(last ? { last: "1" } : {}) })
      .finally(() => { if (!last) uploads--; else reads--; watchUi(); });
  };
  timers.push(setInterval(() => {
    // Uploads are not awaited; on a slow uplink at most MAX_UPLOADS plain frames are in flight.
    if (busy || !call || uploads >= MAX_UPLOADS) return;
    const first = grab(wantBurst);
    wantBurst = false;
    if (!first) return;
    busy = true;
    watchUi();
    send(first, false);
    setTimeout(() => {
      busy = false;
      const f = call === c && grab(true);
      // The reply to the last frame comes once the server read it (it waits for a running read):
      // poll the state at once, so the change reaches Live without waiting for the next poll (L4).
      if (f) send(f, true).then(() => call === c && pollNow());
      watchUi();
    }, BURST_GAP_MS);
  }, GATE_MS));
  timers.push(setInterval(() => flushEv(c), 2000));
  ev("start", { engine: eng, v: __BUILD__ }); // page build: call-log shows a stale cached page
  // One poll at a time: an older reply never renders after a newer one (R13). A poll asked for while
  // one runs goes right after it.
  let again = false;
  const pollNow = async () => {
    if (!call) return;
    if (polling) { again = true; return; }
    polling = true;
    try {
      const s = await readState(c.id, c.secret);
      if (call === c && s) { render(s); live?.camera(s); }
    } finally {
      polling = false;
      if (again && call === c) { again = false; pollNow(); }
    }
  };
  timers.push(setInterval(pollNow, 1200));

  if (eng === "live") {
    try {
      const lc = liveCtx;
      const l = await startLive({
        fnBase: config.fn_base, call: c, ctx: lc,
        isMuted: () => muted,
        onCaption: caption,
        onLost: () => call === c && fail("net"),
        onSpeech: () => { wantBurst = true; ev("speech"); }, // F5: fresh read by the time the customer finishes
        onEvent: ev,
      });
      if (stale()) return l.stop();
      live = l;
      show("live");
    } catch (e) {
      if (stale()) return;
      fail(String(e?.message || e) === "permission_denied" ? "mic" : "net");
    }
    return;
  }

  try {
    const ag = config.agents?.[eng] ?? { agent_id: config.agent_id, key: config.key };
    if (client && client.__agent !== ag.agent_id) client = null;
    client ??= Object.assign(createWonderful({ key: ag.key, agentId: ag.agent_id, baseUrl: config.base_url, storageKey: `hfh-customer-${eng}` }), { __agent: ag.agent_id });
    const old = await client.getActiveSessions("voice").catch(() => []);
    await Promise.all(old.map((s) => s.close().catch(() => {})));
    if (stale()) return;
    session = client.createSession({ agentId: ag.agent_id, modality: "voice", source: "in_website", locale: "th", metadata: { call_id: c.id, channel: "video" } });
    voice = session.connectVoice();
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timeout")), 20000);
      let ok = false;
      stops.push(() => clearTimeout(timer));
      stops.push(voice.subscribe((st) => {
        if (st.status === "connected" && !ok) {
          ok = true;
          clearTimeout(timer);
          resolve();
        } else if (st.status === "failed" || st.status === "ended") {
          clearTimeout(timer);
          if (!ok) reject(new Error(st.error?.code || st.status));
          else if (call) finish();
        }
      }));
    });
    if (stale()) return;
    stops.push(session.subscribe((m) => {
      if (m.role !== "user" && m.role !== "assistant") return;
      if (m.type === "thinking" || m.type === "action") return;
      const text = (typeof m.content === "string" ? m.content : m.content?.text || "").trim();
      if (text && !/^\[[A-Z_]+\]/.test(text)) { caption(m.role, text); ev(m.role === "user" ? "heard" : "say"); }
    }, { onStatus: (s) => s === "closed" && call && finish() }));
    show("live");
  } catch (e) {
    if (stale()) return;
    fail(String(e?.message || e) === "permission_denied" ? "mic" : "net");
  }
}

document.addEventListener("click", (e) => {
  const el = e.target.closest("button");
  if (!el) return;
  if (el.id === "go" || el.hasAttribute("data-go")) start();
  else if (el.hasAttribute("data-cancel")) cancel();
  else if (el.dataset.lang) setLang(el.dataset.lang);
  else if (el.id === "hang") finish();
  else if (el.id === "mute") {
    muted = !muted;
    voice?.setMuted(muted);
    el.setAttribute("aria-pressed", String(muted));
    el.setAttribute("aria-label", muted ? t().unmute : t().mute);
    $("muteIcon").setAttribute("href", muted ? "#i-micoff" : "#i-mic");
  }
});
document.addEventListener("visibilitychange", async () => {
  const st = app.dataset.state;
  if (document.visibilityState === "hidden" && (st === "connecting" || st === "perm") && call) fail("hidden");
  if (document.visibilityState !== "visible" || st !== "live" || !call) return;
  // Back from another tab or the lock screen (iOS): screen lock, audio and camera may be gone (R11).
  const c = call;
  if (!wakeLock || wakeLock.released) wakeLock = (await navigator.wakeLock?.request("screen").catch(() => null)) ?? null;
  liveCtx?.play.resume().catch(() => {});
  if (stream?.getVideoTracks().some((tr) => tr.readyState === "live")) return;
  const cam = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: { facingMode: { ideal: "environment" }, width: { ideal: 1920 }, height: { ideal: 1080 } },
  }).catch(() => null);
  if (!cam) return;
  if (call !== c) return cam.getTracks().forEach((tr) => tr.stop());
  stream?.getTracks().forEach((tr) => tr.stop());
  stream = cam;
  video.srcObject = cam;
  video.play().catch(() => {});
  lastGrid = null;
});
setLang(lang);
show("idle");
