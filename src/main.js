// Customer camera page: Thai voice with the Wonderful agent (Chat SDK browser voice) while the
// back camera streams frames the agent looks at. The API is another origin, so the page writes
// with form POSTs in no-cors mode (fire and forget) and reads its call state through a <script>
// tag. Every request carries this call's own id and secret, made here.
import { createWonderful } from "@wonderful/web";
import config from "../config.json";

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

// Frame gate: send a burst when the picture changed (one cell is enough: a single LED), or every 4 s.
// A burst is 3 frames 300 ms apart, so a blinking light shows; its last frame asks the server to read
// the lights in the background, so the agent's look answers at once.
const GW = 32, GH = 18, CELL = 28, MEAN = 2.5, KEEPALIVE_MS = 4000, MAX_SIDE = 960, QUALITY = 0.72;
const BURST = 3, BURST_GAP_MS = 300;
const big = document.createElement("canvas");
const small = Object.assign(document.createElement("canvas"), { width: GW, height: GH });
let lastGrid = null, lastAt = 0, seq = 0;
function grab(force = false) {
  const w = video.videoWidth, h = video.videoHeight;
  if (!w || !h) return null;
  const g = small.getContext("2d", { willReadFrequently: true });
  g.drawImage(video, 0, 0, GW, GH);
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
  const s = Math.min(1, MAX_SIDE / Math.max(w, h));
  big.width = Math.round(w * s);
  big.height = Math.round(h * s);
  big.getContext("2d").drawImage(video, 0, 0, big.width, big.height);
  return { jpeg: big.toDataURL("image/jpeg", QUALITY).split(",")[1], diff: Math.round(diff * 10) / 10, seq: seq++ };
}

let client = null, session = null, voice = null, stream = null, wakeLock = null;
let call = null; // { id, secret }
let timers = [], stops = [], muted = false, endingTimer = 0, lastBooked = "";

function show(state) {
  app.dataset.state = state;
  const live = state === "live";
  $("start").hidden = !(state === "idle" || state === "failed" || state === "ended");
  $("connecting").hidden = state !== "connecting";
  $("live").hidden = !live;
  $("watch").hidden = !live;
  $("shade").hidden = !(live || state === "connecting");
  video.classList.toggle("fv-hidden", !(live || state === "connecting"));
}

function caption(role, text) {
  const el = role === "user" ? $("capMe") : $("capAgent");
  el.textContent = text;
  el.hidden = false;
}

function render(s) {
  if (!s) return;
  const card = s.card, slots = s.slots, booked = s.booked;
  $("booked").hidden = !booked;
  $("slots").hidden = !(slots?.length && !booked);
  $("card").hidden = !(card && !booked && !slots?.length);
  if (booked) {
    $("bookedLabel").textContent = booked.label;
    $("bookedTech").textContent = `${booked.tech_name} · ส่ง SMS ยืนยันแล้ว`;
    lastBooked = booked.label;
  } else if (slots?.length) {
    $("chips").replaceChildren(...slots.map((x) => Object.assign(document.createElement("span"), { className: "fv-chip", textContent: x.label })));
  } else if (card) {
    $("card").classList.toggle("fv-card-done", Boolean(card.done));
    $("cardStep").textContent = card.done ? "✓ เรียบร้อย" : card.step ? `ขั้นที่ ${card.step}${card.total ? `/${card.total}` : ""}` : "คำแนะนำ";
    $("cardTitle").textContent = card.title || "";
    $("cardText").textContent = card.text || "";
  }
  // The agent ended the call (end_call): hang up after its goodbye.
  if (s.ended && !endingTimer) endingTimer = setTimeout(() => finish(s.ended.summary), 4500);
}

function teardown() {
  timers.forEach(clearInterval);
  timers = [];
  stops.forEach((f) => f());
  stops = [];
  clearTimeout(endingTimer);
  endingTimer = 0;
  voice?.close();
  voice = null;
  session?.close().catch(() => {});
  session = null;
  stream?.getTracks().forEach((t) => t.stop());
  stream = null;
  wakeLock?.release().catch(() => {});
  wakeLock = null;
  if (call) post({ op: "end", call_id: call.id, secret: call.secret });
  call = null;
}

function finish(summary) {
  teardown();
  $("title").textContent = "จบการสนทนาแล้ว";
  $("lead").textContent = summary || (lastBooked ? `นัดหมายช่าง ${lastBooked}` : "ขอบคุณที่ใช้บริการค่ะ");
  $("go").textContent = "เริ่มใหม่";
  $("error").hidden = true;
  show("ended");
}

function fail(msg) {
  teardown();
  $("error").textContent = msg;
  $("error").hidden = false;
  $("go").textContent = "ลองอีกครั้ง";
  show("failed");
}

async function start() {
  show("connecting");
  lastBooked = "";
  ["capMe", "capAgent", "card", "slots", "booked"].forEach((id) => ($(id).hidden = true));
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 } },
    });
  } catch {
    return fail("เปิดกล้องไม่ได้ กรุณาอนุญาตให้ใช้กล้อง แล้วลองอีกครั้ง");
  }
  video.srcObject = stream;
  await video.play().catch(() => {});
  wakeLock = (await navigator.wakeLock?.request("screen").catch(() => null)) ?? null;

  call = { id: crypto.randomUUID(), secret: rnd(16) };
  const c = call;
  await post({ op: "start", call_id: c.id, secret: c.secret });
  lastGrid = null;
  seq = 0;
  // Frames from now on, so the agent can look from its first turn.
  let busy = false, reading = false;
  const send = (f, last) =>
    post({ op: "frame", call_id: c.id, secret: c.secret, seq: String(f.seq), diff: String(f.diff), jpeg: f.jpeg, ...(last ? { last: "1" } : {}) });
  timers.push(setInterval(async () => {
    if (busy || !call) return;
    const first = grab();
    if (!first) return;
    busy = true;
    try {
      await send(first, false);
      for (let i = 1; i < BURST && call === c; i++) {
        await new Promise((r) => setTimeout(r, BURST_GAP_MS));
        const f = grab(true);
        if (!f) break;
        const last = i === BURST - 1 && !reading;
        if (!last) await send(f, false);
        else {
          // The reply comes after the read (~2 s): do not hold the next burst for it.
          reading = true;
          send(f, true).finally(() => (reading = false));
        }
      }
    } finally {
      busy = false;
    }
  }, 1000));
  timers.push(setInterval(async () => {
    if (!call) return;
    render(await readState(c.id, c.secret));
  }, 1200));

  try {
    client ??= createWonderful({ key: config.key, agentId: config.agent_id, baseUrl: config.base_url, storageKey: "hfh-customer" });
    const old = await client.getActiveSessions("voice").catch(() => []);
    await Promise.all(old.map((s) => s.close().catch(() => {})));
    session = client.createSession({ agentId: config.agent_id, modality: "voice", source: "in_website", locale: "th", metadata: { call_id: c.id, channel: "video" } });
    voice = session.connectVoice();
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timeout")), 20000);
      let ok = false;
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
    stops.push(session.subscribe((m) => {
      if (m.role !== "user" && m.role !== "assistant") return;
      if (m.type === "thinking" || m.type === "action") return;
      const text = (typeof m.content === "string" ? m.content : m.content?.text || "").trim();
      if (text && !/^\[[A-Z_]+\]/.test(text)) caption(m.role, text);
    }, { onStatus: (s) => s === "closed" && call && finish() }));
    show("live");
  } catch (e) {
    const code = String(e?.message || e);
    fail(code === "permission_denied" ? "เปิดไมค์ไม่ได้ กรุณาอนุญาตให้ใช้ไมโครโฟน แล้วลองอีกครั้ง" : "เชื่อมต่อไม่สำเร็จ ลองอีกครั้งนะคะ");
  }
}

$("go").addEventListener("click", start);
$("hang").addEventListener("click", () => finish());
$("mute").addEventListener("click", () => {
  muted = !muted;
  voice?.setMuted(muted);
  $("mute").textContent = muted ? "🔇" : "🎙";
  $("mute").classList.toggle("fv-round-on", muted);
});
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden" && app.dataset.state === "connecting") fail("หน้าจอถูกปิดระหว่างเชื่อมต่อ ลองอีกครั้งนะคะ");
});
show("idle");
