// Customer camera page: Thai voice with the Wonderful agent (Chat SDK browser voice) while the
// back camera streams frames the agent looks at. The API is another origin, so the page writes
// with form POSTs in no-cors mode (fire and forget) and reads its call state through a <script>
// tag. Every request carries this call's own id and secret, made here.
import { createWonderful } from "@wonderful/web";
import config from "../config.json";
import { T } from "./i18n.js";
import { startLive } from "./live/live.js";
import { REC, makeRec, offer, badge } from "./rec.js";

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

// Frame gate: send a burst when the picture changed inside the camera window (U1: what the customer
// sees is what the AI reads; one cell is enough, a single LED), or every 2 s (F1).
// A burst is 2 frames 300 ms apart, so a blinking light shows (L2); its last frame asks the server to
// read the lights in the background. Frames are cropped to the band (L1) and sent without waiting
// for the upload, so the read starts ~0.3 s + one upload after the change.
const GW = 48, GH = 36, CELL = 32, MEAN = 2.5, KEEPALIVE_MS = 2000, MAX_SIDE = 960, QUALITY = 0.72;
const BURST_GAP_MS = 300, GATE_MS = 300, MAX_UPLOADS = 2;
const big = document.createElement("canvas");
const small = Object.assign(document.createElement("canvas"), { width: GW, height: GH });
let lastGrid = null, lastAt = 0, seq = 0, wantBurst = false;

/** The camera window in video pixels: the part of the video the 4:3 window shows (object-fit:
 * cover, centred). Used for the gate and the sent crop. Mirrored in scripts/crop.py for the benches. */
function band(w, h) {
  const r = $("cam").getBoundingClientRect();
  if (!r.width || !r.height) return [0, 0, w, h];
  const sc = Math.max(r.width / w, r.height / h);
  const cw = Math.min(w, r.width / sc), ch = Math.min(h, r.height / sc);
  return [Math.round((w - cw) / 2), Math.round((h - ch) / 2), Math.round(cw), Math.round(ch)];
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
let pollNow = null; // this call's state poll (set in start)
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
const urlEngine = ENGINE_ALIAS[(new URLSearchParams(location.search).get("engine") || "").split("?")[0]] || "";
// The server picks the engine from the presenter's setting at call start; the page uses the engine
// the server confirms (13 Dec: a slow engine lookup on 4G fell back to W). Default L.
let engine = urlEngine || "live";
let live = null, liveCtx = null, rec = null, recT0 = 0; // rec: ?rec=1 call audio (rec.js)

// ---------- brand (stage 5) ----------
// AIS (อุ่นใจ) or True (มะลิ). ?brand=ais|true wins; else the presenter's pick (read at load, cached).
// The call row keeps the brand it started with: prompt, greeting and SMS follow it. Logos: docs/brand.md.
const BRANDS = {
  ais: { name: { th: "อุ่นใจ", en: "Aunjai" }, service: "AIS 3BB Fibre", logo: "brand/ais-3bb-fibre3-logo.png", av: "อ", theme: "#1E3D35" },
  true: { name: { th: "มะลิ", en: "Mali" }, service: "True Online", logo: "brand/true-logo-red.png", av: "ม", theme: "#5A0E14" },
};
const urlBrand = BRANDS[new URLSearchParams(location.search).get("brand")] ? new URLSearchParams(location.search).get("brand") : "";
let brand = urlBrand || (() => { try { return BRANDS[localStorage.getItem("fh-brand")] ? localStorage.getItem("fh-brand") : "ais"; } catch { return "ais"; } })();
function setBrand(b) {
  if (!BRANDS[b]) return;
  brand = b;
  const B = BRANDS[b];
  document.documentElement.dataset.brand = b;
  document.title = `${B.service} · ${B.name.th}`;
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", B.theme);
  $("logo").src = B.logo; $("logo").alt = B.service;
  document.querySelectorAll(".fh-av").forEach((el) => (el.textContent = B.av));
  if (!urlBrand) try { localStorage.setItem("fh-brand", b); } catch {}
  if (typeof setLang === "function" && lang) setLang(lang);
}

// ---------- language ----------
let lang = "th";
try { lang = localStorage.getItem("fh-lang") === "en" ? "en" : "th"; } catch {}
/** Screen text for the language, with {a} = this brand's assistant name. */
const fill = (o, a) => (typeof o === "string" ? o.replaceAll("{a}", a) : o && typeof o === "object" && !Array.isArray(o) ? Object.fromEntries(Object.entries(o).map(([k, v]) => [k, fill(v, a)])) : o);
const tCache = {};
const t = () => (tCache[`${brand}:${lang}`] ??= fill(T[lang], BRANDS[brand].name[lang]));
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
  if (!lastState) strip(null);
  if (lastState) render(lastState);
  try { localStorage.setItem("fh-lang", l); } catch {}
}

function show(state) {
  app.dataset.state = state;
}

// Fah's last line goes in the card (U2: no customer caption on screen; the test log keeps both).
let sayText = "";
function caption(role, text) {
  if (role === "user") return;
  sayText = text;
  $("say").textContent = text;
  $("sayRow").hidden = false;
  $("card").hidden = false;
}

// ---------- light strip (U3) ----------
// Lights in the router's real order (docs: vision.ts SYSTEM, from the 3BB manual and the AIS sheet).
// Wi-Fi is one dot: the reading has one value for 2.4G and 5G.
const L = (k, n) => [k, n];
const LANS = (o) => o.map((i) => L(`lan.${i}`, `LAN${i}`));
const ORDER = {
  T620A: [L("power", "PWR"), L("pon", "PON"), L("los", "LOS"), L("wan", "WAN"), ...LANS([4, 3, 2, 1]), L("wlan", "Wi-Fi"), L("wps", "WPS")],
  GN542VF: [L("power", "PWR"), L("pon", "PON"), L("los", "LOS"), L("wan", "WAN"), ...LANS([1, 2, 3, 4]), L("wlan", "Wi-Fi"), L("wps", "WPS")],
  HG8145X6N: [L("power", "POWER"), L("pon", "PON"), L("los", "LOS"), ...LANS([1, 2, 3, 4]), L("wlan", "WLAN"), L("wps", "WPS")],
};
const DEVICE = { T620A: "T3 T620A", GN542VF: "Skyworth GN542VF", HG8145X6N: "Huawei HG8145X6N" };
const LED = { on: "on", off: "off", blinking: "blink", red: "red", red_blinking: "redb" };
const devOf = (d) => Object.keys(ORDER).find((k) => String(d || "").toUpperCase().includes(k)) || "";
let stripSeq = null;
function strip(seen) {
  const lights = seen?.ok_lights, dev = devOf(seen?.ok_device);
  const order = ORDER[dev] || ORDER.GN542VF;
  $("leds").replaceChildren(...order.map(([k, n]) => {
    const v = k.startsWith("lan.") ? lights?.lan?.[k.slice(4)] : lights?.[k];
    const d = document.createElement("span");
    d.className = `fh-led ${LED[v] || "unk"}`;
    d.append(document.createElement("i"), Object.assign(document.createElement("b"), { textContent: n }));
    return d;
  }));
  $("dev").textContent = lights ? DEVICE[dev] || seen?.ok_device || "" : t().reading;
  $("strip").classList.toggle("stale", Boolean(lights) && seen?.quality !== "ok");
  // Pulse on each new read: shows the room the strip is live.
  if (seen?.seq != null && seen.seq !== stripSeq) {
    stripSeq = seen.seq;
    const el = $("strip");
    el.classList.remove("pulse");
    void el.offsetWidth;
    el.classList.add("pulse");
  }
}

// ---------- checked trail (U7) ----------
const TRAIL = ["look", "restart", "back", "reset", "line", "booked"];
let trail = new Set();
function drawTrail(id) {
  const el = $(id), done = TRAIL.filter((k) => trail.has(k));
  el.hidden = !done.length;
  el.replaceChildren(...done.map((k, i) => {
    const li = document.createElement("li");
    if (i === done.length - 1 && id === "trail") li.className = "now";
    li.innerHTML = '<svg class="i"><use href="#i-check"/></svg>';
    li.append(t().trail[k]);
    return li;
  }));
}

// ---------- start-up countdown (U4) ----------
const STARTUP_S = 120; // AIS steps: wait about 2 minutes
let powerOnAt = 0;
function tickUp() {
  if ($("up").hidden || !powerOnAt) return;
  const left = Math.max(0, STARTUP_S - (Date.now() - powerOnAt) / 1000);
  $("upTime").textContent = left > 0 ? `${Math.floor(left / 60)}:${String(Math.floor(left % 60)).padStart(2, "0")}` : t().almost;
  $("upTime").classList.toggle("fh-small", left <= 0);
  $("upArc").style.strokeDashoffset = String(132 * (left / STARTUP_S));
}

let picking = "", restartAt = 0;
function render(s) {
  if (!s) return;
  lastState = s;
  const seen = s.seen, card = s.card, slots = s.slots, booked = s.booked;
  if (seen?.key && seen.key !== lastKey) { lastKey = seen.key; ev("key", { key: lastKey }); }
  const up = !booked && !slots?.length && (card?.path === "starting_up" || Boolean(seen?.starting_up));
  // Trail: what has happened in this call so far.
  if (seen?.ok_lights) trail.add("look");
  if ((up || seen?.diagnosis === "no_power" || card?.path === "no_power") && !trail.has("restart")) { trail.add("restart"); restartAt = Date.now(); }
  // "Back to normal" only once the restart has run a while (17 Dec, a718bfb9: an earlier "normal" card ticked it while the lights were off).
  if (trail.has("restart") && card?.done && !up && seen?.diagnosis === "normal" && Date.now() - restartAt > 20000) trail.add("back");
  if (s.reset?.status === "done") trail.add("reset");
  if (slots?.length || booked) trail.add("line");
  if (booked) trail.add("booked");
  drawTrail("trail");
  strip(seen);

  // Remote signal reset (stage 2): its card stays until times or a booking show.
  const reset = s.reset?.status === "running" || s.reset?.status === "done" ? s.reset.status : "";
  const mode = booked ? "booked" : slots?.length ? "slots" : reset ? "reset" : up ? "up" : card ? "step" : "";
  for (const id of ["booked", "slots", "reset", "up", "step"]) $(id).hidden = mode !== id;
  $("card").dataset.mode = mode;
  $("card").hidden = !mode && !sayText;
  if (booked) {
    $("bookedLabel").textContent = pickEn(booked, "label", "label_en");
    $("bookedTech").textContent = `${booked.tech_name} · ${t().smsSent}`;
    lastBooked = booked;
  } else if (slots?.length) {
    const tap = Boolean(live);
    $("chips").replaceChildren(...slots.map((x) => {
      const b = Object.assign(document.createElement(tap ? "button" : "div"), { className: "fh-chip" });
      if (tap) { b.type = "button"; b.dataset.slot = x.id; b.disabled = Boolean(picking); }
      b.classList.toggle("busy", picking === x.id);
      b.append(Object.assign(document.createElement("span"), { textContent: pickEn(x, "label", "label_en") }));
      if (picking === x.id) b.append(Object.assign(document.createElement("small"), { textContent: t().booking }));
      return b;
    }));
    if (!picking) $("slotNote").textContent = tap ? t().tapIt : t().sayIt;
  } else if (reset) {
    const done = reset === "done";
    $("reset").className = `fh-step${done ? " fh-ok" : " fh-run"}`;
    $("resetIcon").setAttribute("href", done ? "#i-check" : "#i-redo");
    $("resetTitle").textContent = done ? t().resetDone : t().resetRun;
    $("resetText").textContent = done ? t().resetDoneP : t().resetRunP;
  } else if (up) {
    $("upTitle").textContent = t().upH;
    if (seen?.starting_up && seen.startup_s != null) {
      const at = Date.now() - (seen.startup_s + (seen.age_s || 0)) * 1000;
      if (!powerOnAt || Math.abs(at - powerOnAt) > 8000) powerOnAt = at;
    }
    const prog = seen?.startup_progress || [];
    const ticks = devOf(seen?.ok_device) === "HG8145X6N" ? ["pon", "wifi"] : ["pon", "wan", "wifi"];
    $("upTicks").replaceChildren(...ticks.map((k) => {
      const sp = Object.assign(document.createElement("span"), { className: prog.includes(k) ? "on" : "" });
      sp.textContent = { pon: "PON", wan: "WAN", wifi: "Wi-Fi" }[k];
      return sp;
    }));
    tickUp();
  } else if (card) {
    const fine = card.path === "normal"; // lights normal, not a fault: no amber wrench
    $("step").className = `fh-step${card.done ? " fh-ok" : fine ? " fh-fine-ic" : ""}`;
    $("stepIcon").setAttribute("href", card.done ? "#i-check" : fine ? "#i-router" : "#i-wrench");
    $("stepTitle").textContent = pickEn(card, "title", "title_en");
    $("stepText").textContent = pickEn(card, "text", "text_en");
  }
  if (!up) powerOnAt = 0;
  // Framing hint (U6): back whenever the picture is not good enough, except while the phone may be down.
  const q = seen?.quality, readsOver = Boolean(booked || slots?.length);
  const hint = readsOver || up ? "" : !seen ? t().hint.start : q && q !== "ok" ? t().hint[q] || "" : "";
  $("hint").textContent = hint;
  $("hint").hidden = !hint;
  $("cam").classList.toggle("bad", Boolean(hint && seen));
  $("guide").hidden = readsOver;
  // The agent ended the call (end_call): hang up after its goodbye.
  // Engine L: wait until Fah's goodbye has played out (13 Dec: it was cut off), else 4.5 s.
  if (s.ended && !endingTimer) {
    if (live) { endingTimer = -1; const c = call; live.whenQuiet().then(() => { if (call === c) finish(s.ended.summary); }); }
    else endingTimer = setTimeout(() => finish(s.ended.summary), 4500);
  }
}

/** U5: a tapped time books exactly like saying it (the same book tool), then Fah confirms it. */
async function pickSlot(id) {
  if (!live || picking || !lastState?.slots?.some((x) => x.id === id)) return;
  const slot = lastState.slots.find((x) => x.id === id), c = call;
  picking = id;
  render(lastState);
  const r = await live.pick(slot);
  if (call !== c) return;
  picking = "";
  if (!r?.ok && r?.error !== "already_booked") $("slotNote").textContent = t().tapFail;
  pollNow?.();
  render(lastState);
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
  if (rec) { offer(rec.stop(), `fh-${(call?.id || "call").slice(0, 8)}`); rec = null; badge("REC saved: tap the bar"); }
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
  picking = "";
  pollNow = null;
  $("strip").classList.remove("reading");
}

let lastEndSummary = "";
function renderEnded(summary) {
  lastEndSummary = summary || "";
  const b = lastBooked;
  $("endLead").textContent = summary || (b ? t().bookedFor(pickEn(b, "label", "label_en")) : t().thanks);
  $("endSum").hidden = !b;
  $("endSms").hidden = !b?.sms;
  if (b) {
    $("endSlot").textContent = t().slotAt(pickEn(b, "label", "label_en"));
    $("endTech").textContent = t().sumTech(b.tech_name);
    $("endCaseRow").hidden = !b.case_id;
    $("endCase").textContent = t().caseNo(String(b.case_id || "").slice(0, 8).toUpperCase());
    $("endSmsText").textContent = b.sms || "";
  }
  drawTrail("endTrail");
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
    if (REC) { try { rec = makeRec(ac); recT0 = rec.start(); badge("REC ●"); } catch (e) { rec = null; badge(`REC failed: ${String(e?.message || e).slice(0, 40)}`, true); } }
  }
  const stale = () => my !== gen;
  failKind = "";
  lastBooked = null;
  lastState = null;
  muted = false;
  $("mute").setAttribute("aria-pressed", "false");
  $("muteIcon").setAttribute("href", "#i-mic");
  trail = new Set(); stripSeq = null; powerOnAt = 0; picking = ""; sayText = "";
  ["step", "reset", "up", "slots", "booked", "sayRow", "trail", "card"].forEach((id) => ($(id).hidden = true));
  $("say").textContent = "";
  strip(null);
  $("hint").textContent = t().hint.start; $("hint").hidden = false; $("cam").classList.remove("bad");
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
  await post({ op: "start", call_id: c.id, secret: c.secret, ...(urlEngine ? { engine: urlEngine } : {}), ...(urlBrand ? { brand: urlBrand } : {}) });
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
    if (confirmed && st.brand && st.brand !== brand) setBrand(st.brand);
  }
  if (!confirmed) return fail("net");
  if (eng !== "live") { rec?.stop(); rec = null; liveCtx?.mic.close().catch(() => {}); liveCtx = null; }
  lastGrid = null;
  seq = 0;
  // Frames from now on, so the agent can look from its first turn.
  let busy = false, uploads = 0, reads = 0;
  const watchUi = () => $("strip").classList.toggle("reading", busy || reads > 0);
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
  ev("start", { engine: eng, v: __BUILD__, brand }); // page build: call-log shows a stale cached page
  if (rec) ev("rec", { t0: recT0 }); // sync point for the film: recording start, same clock as every event
  // One poll at a time: an older reply never renders after a newer one (R13). A poll asked for while
  // one runs goes right after it.
  let again = false;
  pollNow = async () => {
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
  timers.push(setInterval(tickUp, 1000));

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
        recIn: rec?.agentIn, onMic: (m) => rec?.mic(m),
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
  else if (el.dataset.slot) pickSlot(el.dataset.slot);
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
setBrand(brand);
setLang(lang);
show("idle");
// No ?brand=: take the presenter's pick (one script read, before any call).
if (!urlBrand) readState("", "").then((st) => st?.brand && st.brand !== brand && setBrand(st.brand));

// Screen QA only (scripts/page-qa.mjs serves the page on localhost): drive states without a call.
if (location.hostname === "localhost") window.__fh = {
  show, render, caption, setLang,
  ended: (b, summary, steps = []) => { lastBooked = b; trail = new Set(steps); renderEnded(summary); show("ended"); },
  live: () => { live = { pick: async () => ({ ok: true }), whenQuiet: async () => {}, stop() {}, camera() {} }; },
  cam: async () => { stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment", width: { ideal: 1920 }, height: { ideal: 1080 } } }); video.srcObject = stream; await video.play(); },
  crop: () => { const b = band(video.videoWidth, video.videoHeight); lastGrid = null; const f = grab(true); return { video: [video.videoWidth, video.videoHeight], band: b, jpeg: f?.jpeg }; },
};
