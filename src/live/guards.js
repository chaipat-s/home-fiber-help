// Page-side guards for engine L (17 Dec practice run, call b2ffb0d8): Gemini Live sometimes skips a tool
// and says the result anyway ("booked" with no book_technician), or speaks the tool name instead of
// calling it ("สวัสดีค่ะบุก_เทคนิเชียน", so end_call never ran). These pure functions let the page do
// what the customer clearly asked for. Shared with scripts/l-stage-probe.mjs, so the probe tests them.

/** Tool names Live may speak instead of calling (Latin or Thai spelling), and any word with "_". */
const LEAK = /\s*(?:call:\s*\w+\s*\{[^}]*\}?|book[\s_]*technician|check[\s_]*line|reset[\s_]*signal|end[\s_]*call|บุ[๊้]?ก[\s_]*เทคนิ(?:เชียน|ค)|เช็[คก][\s_]*ไลน์|รีเซ็ต[\s_]*ซิกแนล|เอ็?นด์[\s_]*คอล)/gi;
const UNDERSCORE = /\s*[A-Za-z0-9]*_[A-Za-z0-9_]*/g; // any other tool-like word (Thai text has no "_")
export const stripLeaks = (t) => String(t || "").replace(/와이\s*파이/g, "ไวไฟ").replace(/[\u1100-\u11ff\u3130-\u318f\uac00-\ud7af\u3040-\u30ff\u4e00-\u9fff]+/g, "").replace(LEAK, "").replace(UNDERSCORE, "").replace(/_/g, "");
/** Which tool a turn's text names instead of calling it ("" if none). */
export function leakedTool(t) {
  const s = String(t || "");
  if (/book[\s_]*technician|บุ[๊้]?ก[\s_]*เทคนิ/i.test(s)) return "book_technician";
  if (/end[\s_]*call|เอ็?นด์[\s_]*คอล/i.test(s)) return "end_call";
  return "";
}

const hourOf = (label) => Number((/(\d{1,2}):\d{2}/.exec(String(label || "")) || [])[1] ?? NaN);
const QUESTION = /ไหม|มั้ย|หรือ|อะไร|ยังไง|อย่างไร|เมื่อไหร่|กี่โมง|\?|ดีคะ|ดีครับ|ได้บ้าง/;

/** The slot the customer clearly picked in `text`, or null. Times on screen: `slots` [{id, label}]. */
export function heardPick(text, slots) {
  const s = String(text || "").replace(/\s+/g, " ");
  if (!slots?.length || !s.trim() || QUESTION.test(s) || /ไม่(?:เอา|สะดวก|ได้|ว่าง)/.test(s)) return null;
  const morning = slots.filter((x) => hourOf(x.label) < 12), afternoon = slots.filter((x) => hourOf(x.label) >= 12);
  const hits = new Set();
  if (/เช้า|morning/i.test(s) && morning.length === 1) hits.add(morning[0]);
  if (/บ่าย|เย็น|afternoon/i.test(s) && afternoon.length === 1) hits.add(afternoon[0]);
  if (/(?:อัน|ช่วง|เวลา)?แรก|first/i.test(s)) hits.add(slots[0]);
  if (slots[1] && /(?:อัน|ช่วง|เวลา)(?:ที่)?สอง|ที่สอง|อันหลัง|second/i.test(s)) hits.add(slots[1]);
  for (const x of slots) {
    const h = hourOf(x.label);
    const th = { 9: "เก้าโมง", 13: "บ่ายโมง", 10: "สิบโมง", 14: "บ่ายสอง" }[h];
    if ((th && s.includes(th)) || new RegExp(`(^|[^0-9])0?${h}(:00| ?โมง| ?น\\.)`).test(s)) hits.add(x);
  }
  return hits.size === 1 ? [...hits][0] : null;
}

/** A turn running away: far longer than any normal turn (p95 126 chars, max 146 in the 17 Dec run) or
 * written like a document (markdown, new lines). 17 Dec probe: Live drifted into a skin-rash answer. */
// Not a plain line break: Live's transcript has them in normal turns (17 Dec probe: the time offer).
export const runaway = (t) => { const s = stripLeaks(t); return s.length > 180 || /\*\*|^\s*#{1,3}\s|^\s*[-*]\s/m.test(s.trim()); };
export const RUNAWAY_NOTE = "(หยุดพูดเรื่องนั้น ไม่เกี่ยวกับการโทรนี้ กลับมาช่วยเรื่องเน็ตบ้านและเราเตอร์ต่อจากเดิม พูดสั้นๆ ประโยคเดียว)";

/** She says it is booked or that the SMS went out. */
export const claimsBooked = (t) => /(นัด|จอง)[^ ]{0,30}(เรียบร้อย|ให้แล้ว|แล้วนะ|แล้วค่ะ)|ส่ง\s*SMS|SMS\s*ยืนยัน|รับเรื่องนัด/.test(String(t || ""));
/** Her turn ends with a goodbye (not the greeting). */
export const isGoodbye = (t) => /(สวัสดีค่ะ|ขอบคุณที่ใช้บริการ[^ ]*)\s*[.!]?\s*$/.test(stripLeaks(t).trim()) && !/เปิดกล้อง|มีปัญหาอะไร/.test(String(t || ""));
/** The customer closes the call ("nothing else", "thanks", "works now"). */
export const closing = (t) => /ไม่มี(?:แล้ว|อะไร)|ขอบคุณ|แค่นี้|ใช้ได้แล้ว|วางสาย|that'?s all|thank/i.test(String(t || ""));

/**
 * What the page should do after one of her turns. state: guest-state (slots, booked, ended);
 * fah: her turn text; cust: the customer's last words; pick: the slot heard from the customer (or null).
 * Returns { book: slot } | { nudge: text } | { end: outcome } | null.
 */
export function afterTurn({ state, fah, cust, pick }) {
  if (!state || state.ended) return null;
  const slots = state.slots || [], booked = Boolean(state.booked);
  const leak = leakedTool(fah);
  if (!booked && slots.length && (claimsBooked(fah) || leak === "book_technician")) {
    if (pick) return { book: pick };
    return { nudge: "(ระบบยังไม่ได้นัดช่าง ห้ามบอกว่านัดแล้ว ถามลูกค้าสั้นๆ ว่าสะดวกเวลาไหน แล้วเรียก book_technician เมื่อลูกค้าเลือก)" };
  }
  if (isGoodbye(fah) || leak === "end_call") {
    if (booked) return { end: "technician_booked" };
    if (!slots.length && closing(cust)) return { end: "resolved" };
  }
  return null;
}

/**
 * The guard as used by the page (live.js) and the probe. io:
 *   tool(name, args) -> Promise<result>  runs a tool through guest-tool (no reply goes to Live)
 *   send(text, complete)                 a hidden user turn into Live (complete false = context only, no reply)
 *   state() -> guest-state               the latest poll
 *   quiet() -> Promise                   resolves when her current turn is over
 *   log(kind, data)                      test log
 */
export function makeGuard(io) {
  let heard = null, timer = 0, busy = false, liveBooking = false, booked = false, lastFah = "", ended = false, liveBooked = false;
  const st = () => ({ ...(io.state() || {}), ...(booked ? { booked: io.state()?.booked || { label: "" } } : {}) });
  async function book(slot, why) {
    if (busy || st().booked) return;
    busy = true;
    try {
      const r = await io.tool("book_technician", { slot_id: slot.id });
      io.log("guard_book", { why, ok: Boolean(r?.ok), err: String(r?.error || "") });
      if (!r?.ok) return;
      booked = true;
      await io.quiet();
      const info = JSON.stringify({ slot: r.slot, tech_name: r.tech_name, sms: r.sms });
      // She already said it was booked (or Live booked it too and got the result): give her the facts
      // silently. Else ask her to confirm once.
      if (liveBooked || claimsBooked(lastFah)) io.send(`[BOOKED] ${info} (ลูกค้าเลือกเวลาด้วยเสียง ระบบนัดให้แล้วตามนี้ คุณยืนยันกับลูกค้าไปแล้ว ไม่ต้องพูดซ้ำ ไม่ต้องเรียก book_technician)`, false);
      else io.send(`(ลูกค้าเลือกเวลาด้วยเสียง ระบบนัดช่างให้แล้ว ไม่ต้องเรียก book_technician อีก ยืนยันเวลาและ SMS กับลูกค้าครั้งเดียว แล้วถามว่ามีอะไรเพิ่มเติมไหม) [BOOKED] ${info}`, true);
    } finally { busy = false; }
  }
  return {
    /** The customer's words so far in this turn. A clear pick books after 1.2 s, unless Live books it. */
    heard(text) {
      const s = st();
      heard = s.booked ? null : heardPick(text, s.slots);
      clearTimeout(timer);
      if (heard) { const h = heard; timer = setTimeout(() => { if (!liveBooking && !st().booked) book(h, "voice"); }, 1200); }
    },
    toolCall(name) { if (name === "book_technician") { liveBooking = true; clearTimeout(timer); } },
    toolDone(name, r) {
      if (name === "book_technician") { liveBooking = false; if (r?.ok || r?.error === "already_booked") { booked = true; liveBooked = true; } }
      if (name === "end_call" && r?.ok) ended = true;
    },
    /** After each of her turns: book what she claimed, correct a false claim, or hang up after a goodbye. */
    turn(fah, cust) {
      lastFah = stripLeaks(fah);
      if (ended) return null;
      const a = afterTurn({ state: st(), fah, cust, pick: heard });
      if (!a) return null;
      io.log("guard", { act: Object.keys(a)[0], leak: leakedTool(fah) });
      if (a.book) book(a.book, "claimed");
      else if (a.nudge) io.send(a.nudge, true);
      else if (a.end) { ended = true; io.tool("end_call", { outcome: a.end, summary: "" }); }
      return a;
    },
  };
}
