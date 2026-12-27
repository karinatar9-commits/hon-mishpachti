// glow-booking — online appointment booking for Glow House (Rinat's clinic).
//
// Public (no login; called by tor/index.html with the publishable key):
//   POST {mode:'config'}                      → business name, services, whether booking is open
//   POST {mode:'slots', service}              → free start times per day for that treatment
//   POST {mode:'book', service, start, name, phone} → books, writes the event to Rinat's calendar, notifies her
//   POST {mode:'booking', token}              → one booking's details (for the cancel page)
//   POST {mode:'find', phone, name}          → her upcoming appointments (phone + name must match), to manage without the link
//   POST {mode:'cancel', token}               → the client cancels her own appointment (only up to cancel_hours before)
//   POST {mode:'confirm', token}              → the client confirms she is coming (link in the 24h reminder)
// Scheduled (pg_cron, header x-cron-key = os_settings.cron_secret):
//   POST {mode:'cron_reminders'}             → app (web push) reminders: 24 hours before (with a confirm link) and on the morning of the day
// Notifications go out as phone notifications from the apps themselves (web push, same keys as Karin OS) — not from
// the WhatsApp bot. Clients opt in on the booking page; Rinat opts in inside her management app.
//   POST {mode:'subscribe', token, sub}       → a client's phone subscribes to reminders for her appointment
//   POST {mode:'admin_push', sub}             → Rinat's phone subscribes to new-booking / cancel / confirm alerts
//   POST {mode:'admin_add', service, staff, start, name, phone, min?, force?} → add an appointment by hand (staff_add: her own)
//   POST {mode:'admin_move', id, start:'YYYY-MM-DDTHH:MM', force?} → move an appointment (also staff_move for her own)
//   POST {mode:'admin_reminded', id, kind}    → Rinat sent a reminder from her own WhatsApp (r24|morning)
// Reminders from Rinat's own phone: every morning her app gets one notification "X reminders to send", and the
// management app lists them with a WhatsApp button that opens her WhatsApp with the message ready (no Green API).
// Staff (header x-staff-token = an employee's own secret link; only its hash is stored, in glow_staff.token_hash):
//   POST {mode:'staff_get'} · {mode:'staff_save', value:{hours,blocks,weekly}} · {mode:'staff_google_url'} ·
//   {mode:'staff_google_disconnect'} · {mode:'staff_push', sub}
// Staff: Rinat ('rinat', her settings are the top-level hours/blocks/weekly) plus employees in glow_staff (e.g. Linoy).
// Every service lists who performs it (services[].staff, in order of preference). A client sees the free times of all
// of them together; the booking goes to the first one in that order who is free at that time. Each person's own
// Google calendar (os_vault google_glowcal for Rinat, google_glowcal_<id> for an employee, each connected with her own
// Google account) blocks only her own time, and her appointments are written only to her calendar.
// Admin (header x-admin-token = Rinat's secret link, or Karin's app session):
//   POST {mode:'admin_get'} · {mode:'admin_save', value} · {mode:'admin_cancel', id} · {mode:'admin_test'}
// WhatsApp bot (header x-bot-key; only its hash is stored, in glow_book_settings.bot_hash):
//   POST {mode:'bot_feed', since?|date?}  → online bookings changed since a time, or for one Israel date
//   POST {mode:'bot_deposit', id, status:'received'|'missing', ref?} → the bot matched (or failed to match) a deposit
//
// Availability = working hours − blocks Rinat defined − everything busy in her Google Calendar − appointments
// booked here. Clients only ever receive free start times; nothing from the calendar itself leaves the server.
// The calendar is reached through Rinat's own Google connection when she has connected it from her app
// (os_vault "google_glowcal", scope calendar.events, consent finished by os-google), otherwise through Karin's
// connection (os_vault "google") once Rinat has shared her calendar with Karin with "make changes to events".
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
import webpush from "npm:web-push@3.6.7";

const SB_URL = Deno.env.get("SUPABASE_URL")!;
const db = createClient(SB_URL, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const CID = (Deno.env.get("GOOGLE_CLIENT_ID") || "").trim().replace(/^["']|["']$/g, "");
const CSECRET = (Deno.env.get("GOOGLE_CLIENT_SECRET") || "").trim().replace(/^["']|["']$/g, "");
const GREEN_ID = (Deno.env.get("GLOW_GREEN_ID") || "").trim();
const GREEN_TOKEN = (Deno.env.get("GLOW_GREEN_TOKEN") || "").trim();
const PAGE = "https://glow.goldchain-ai.com/";
const TZ = "Asia/Jerusalem";
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-admin-token, x-staff-token", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const json = (o: unknown, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { ...CORS, "Content-Type": "application/json", "Cache-Control": "no-store" } });

// ---------- time (everything the client sees is Israel time; everything stored is UTC) ----------
const fmtParts = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
function local(ms: number) {
  const p: any = Object.fromEntries(fmtParts.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, min: +p.hour * 60 + +p.minute };
}
function offsetMin(ms: number) { const l = local(ms); const [y, m, d] = l.date.split("-").map(Number); return Math.round((Date.UTC(y, m - 1, d, 0, l.min) - Math.floor(ms / 60000) * 60000) / 60000); }
// local date + minutes after midnight → UTC ms (handles the two clock changes a year)
function toUtc(date: string, min: number) {
  const [y, m, d] = date.split("-").map(Number);
  const guess = Date.UTC(y, m - 1, d, 0, min);
  let t = guess - offsetMin(guess) * 60000;
  const o2 = offsetMin(t); if (guess - o2 * 60000 !== t) t = guess - o2 * 60000;
  return t;
}
const addDays = (date: string, n: number) => { const [y, m, d] = date.split("-").map(Number); return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10); };
const weekday = (date: string) => { const [y, m, d] = date.split("-").map(Number); return new Date(Date.UTC(y, m - 1, d)).getUTCDay(); };
const hm = (s: string) => { const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || "")); return m ? Math.min(1440, +m[1] * 60 + +m[2]) : NaN; };
const pad = (n: number) => String(n).padStart(2, "0");
const minStr = (min: number) => `${pad(Math.floor(min / 60))}:${pad(min % 60)}`;
const DAYS = ["ראשון", "שני", "שלישי", "רביעי", "חמישי", "שישי", "שבת"];
function whenText(ms: number) { const l = local(ms); const [, m, d] = l.date.split("-").map(Number); return `יום ${DAYS[weekday(l.date)]} ${d}.${m} בשעה ${minStr(l.min)}`; }

// ---------- settings ----------
type Svc = { id: string; cat: string; name: string; min: number; price: number | null; on: boolean; deposit?: number | null; prep?: string; prep_img?: string; staff?: string[]; staff_extra?: { id: string; from: string; to: string }[] };
async function loadSettings() {
  const { data } = await db.from("glow_book_settings").select("value,admin_hash,bot_hash").eq("id", "main").maybeSingle();
  return { S: (data?.value || {}) as any, adminHash: data?.admin_hash as string | null, botHash: data?.bot_hash as string | null };
}
const clampInt = (v: unknown, lo: number, hi: number, def: number) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : def; };
const cleanText = (v: unknown, max: number) => String(v ?? "").replace(/[\u0000-\u001f<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
const isDate = (s: unknown) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s + "T00:00:00Z"));
// everything Rinat saves is re-validated here, so a bad value can never break the public page
// working hours, one-off blocks and weekly breaks: the same shape for Rinat and for each employee
function sanitizeAvail(v: any, prev: any) {
  const hours: any = {};
  for (let d = 0; d < 7; d++) {
    const h = v?.hours?.[d] || prev?.hours?.[d] || {};
    let f = hm(h.from), t = hm(h.to);
    if (!Number.isFinite(f)) f = 540; if (!Number.isFinite(t)) t = 1140;
    hours[d] = { on: !!h.on && t > f, from: minStr(f), to: minStr(Math.max(t, f)) };
  }
  const blocks = (Array.isArray(v?.blocks) ? v.blocks : []).slice(0, 200).map((b: any) => {
    if (!isDate(b?.from_date)) return null;
    const to_date = isDate(b?.to_date) && b.to_date >= b.from_date ? b.to_date : b.from_date;
    const f = hm(b.from), t = hm(b.to); const all = !!b.all_day || !Number.isFinite(f) || !Number.isFinite(t) || t <= f;
    return { id: cleanText(b.id, 40) || crypto.randomUUID(), from_date: b.from_date, to_date, all_day: all, from: all ? "" : minStr(f), to: all ? "" : minStr(t), note: cleanText(b.note, 80) };
  }).filter(Boolean);
  const weekly = (Array.isArray(v?.weekly) ? v.weekly : []).slice(0, 50).map((b: any) => {
    const wd = clampInt(b?.wd, 0, 6, -1), f = hm(b?.from), t = hm(b?.to);
    if (wd < 0 || !Number.isFinite(f) || !Number.isFinite(t) || t <= f) return null;
    return { id: cleanText(b.id, 40) || crypto.randomUUID(), wd, from: minStr(f), to: minStr(t), note: cleanText(b.note, 80) };
  }).filter(Boolean);
  // hours for specific dates (override the weekly hours for that date), and whether only those dates are open
  const dates: any = {};
  const today = new Date().toISOString().slice(0, 10), last = new Date(Date.now() + 400 * 86400_000).toISOString().slice(0, 10);
  for (const [d, x] of Object.entries(v?.dates && typeof v.dates === "object" ? v.dates : {}).slice(0, 500) as [string, any][]) {
    if (!isDate(d) || d < addDays(today, -7) || d > last) continue;
    let f = hm(x?.from), t = hm(x?.to); if (!Number.isFinite(f)) f = 540; if (!Number.isFinite(t)) t = 1140;
    dates[d] = { on: !!x?.on && t > f, from: minStr(f), to: minStr(Math.max(t, f)) };
  }
  // the last date open for booking (her choice); empty = rolling, horizon_days ahead
  const open_until = isDate(v?.open_until) ? String(v.open_until) : "";
  return { hours, blocks, weekly, dates, dates_only: !!v?.dates_only, open_until };
}
const STAFF_IDS = /^[a-z0-9]{2,20}$/;
function sanitizeSettings(v: any, prev: any, staffIds: string[] = ["rinat"]) {
  const { hours, blocks, weekly, dates, dates_only, open_until } = sanitizeAvail(v, prev);
  const seen = new Set<string>();
  const services = (Array.isArray(v?.services) ? v.services : []).slice(0, 40).map((s: any) => {
    const name = cleanText(s?.name, 60); if (!name) return null;
    let id = String(s?.id || "").toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 40) || "s-" + crypto.randomUUID().slice(0, 8);
    while (seen.has(id)) id += "x"; seen.add(id);
    const price = s?.price === "" || s?.price == null ? null : Math.max(0, Math.min(100000, Number(s.price) || 0));
    const deposit = s?.deposit === "" || s?.deposit == null ? null : Math.max(0, Math.min(5000, Math.round(Number(s.deposit) || 0)));
    const st = (Array.isArray(s?.staff) ? s.staff : ["rinat"]).map((x: unknown) => String(x)).filter((x: string, i: number, a: string[]) => STAFF_IDS.test(x) && staffIds.includes(x) && a.indexOf(x) === i);
    // extra people for this treatment on a date range only (e.g. Rinat also does full-body laser for two weeks)
    const today = new Date().toISOString().slice(0, 10);
    const staff_extra = (Array.isArray(s?.staff_extra) ? s.staff_extra : []).filter((x: any) => STAFF_IDS.test(String(x?.id)) && staffIds.includes(String(x.id)) && isDate(x?.from) && isDate(x?.to) && x.to >= x.from && x.to >= addDays(today, -1)).slice(0, 10).map((x: any) => ({ id: String(x.id), from: x.from, to: x.to }));
    // instructions the client gets for this treatment (shown after booking, on her appointment page, in the reminder)
    const prep = String(s?.prep ?? "").replace(/\r/g, "").replace(/[<>\u0000-\u0008\u000b-\u001f]/g, "").slice(0, 2000).trim();
    const prep_img = /^[a-z0-9][a-z0-9_\-\/]{0,80}\.(jpg|jpeg|png|webp)$/i.test(String(s?.prep_img || "")) ? String(s.prep_img) : "";
    return { id, cat: cleanText(s.cat, 40), name, min: clampInt(s.min, 5, 600, 30), price, deposit, on: s.on !== false, staff: st.length ? st : ["rinat"], ...(staff_extra.length ? { staff_extra } : {}), ...(prep ? { prep } : {}), ...(prep_img ? { prep_img } : {}) };
  }).filter(Boolean);
  return {
    live: !!v?.live,
    business: cleanText(v?.business, 80) || "Glow House",
    address: cleanText(v?.address, 120),
    // which calendar is written to and which mailbox is notified are fixed in the database, not editable from the settings screen
    calendar_id: prev?.calendar_id || "",
    notify_email: prev?.notify_email || "",
    notify_phone: normPhone(v?.notify_phone) || "",
    whatsapp: normPhone(v?.whatsapp) || "",
    show_prices: !!v?.show_prices,
    deposit_on: !!v?.deposit_on,
    deposit_amount: clampInt(v?.deposit_amount, 0, 5000, 0),
    bit_phone: normPhone(v?.bit_phone) || "",
    // a ready payment link that opens Bit directly (e.g. a Morning / Grow payment link); https only
    bit_url: /^https:\/\/[a-z0-9.-]+\.[a-z]{2,}\/[^\s"'<>]{0,400}$/i.test(String(v?.bit_url || "").trim()) ? String(v.bit_url).trim() : "",
    // only a real PayBox link is accepted, so the button can never send a client somewhere else
    paybox_url: /^https:\/\/(?:[a-z0-9-]+\.)*(?:payboxapp\.com|paybox\.co\.il|payboxapp\.page\.link)\/[^\s"'<>]{1,300}$/i.test(String(v?.paybox_url || "").trim()) ? String(v.paybox_url).trim() : "",
    step_min: [10, 15, 20, 30, 60].includes(+v?.step_min) ? +v.step_min : 15,
    // the gap kept after an appointment when clients book online. It is applied only in availability(): the stored "busy"
    // range is the appointment itself, so Rinat/Linoy can still put an appointment right after another by hand.
    buffer_min: clampInt(v?.buffer_min, 0, 60, 0),
    lead_min: clampInt(v?.lead_min, 0, 7 * 1440, 180),
    horizon_days: clampInt(v?.horizon_days, 1, 90, 30),
    show_per_day: clampInt(v?.show_per_day, 0, 24, 0),
    cancel_hours: clampInt(v?.cancel_hours, 0, 168, 12),
    terms: String(v?.terms ?? prev?.terms ?? "").replace(/\r/g, "").replace(/[<>\u0000-\u0008\u000b-\u001f]/g, "").slice(0, 8000).trim(),
    remind_24: v?.remind_24 !== false,
    remind_morning: v?.remind_morning !== false,
    morning_hour: clampInt(v?.morning_hour, 5, 12, 8),
    max_per_phone: clampInt(v?.max_per_phone, 1, 10, 3),
    hours, blocks, weekly, dates, dates_only, open_until, services,
  };
}

// ---------- people input ----------
function normPhone(v: unknown) {
  let d = String(v ?? "").replace(/\D/g, "");
  if (d.startsWith("972")) d = "0" + d.slice(3);
  return /^05\d{8}$/.test(d) ? d : "";
}
// The name ends up in a calendar title that another automation reads, so only letters, spaces, ' and - are kept.
function normName(v: unknown) {
  return String(v ?? "").normalize("NFC").replace(/[^\p{L}\p{M} '\-]/gu, " ").replace(/\s+/g, " ").trim().split(" ").slice(0, 4).join(" ").slice(0, 30).trim();
}
async function sha(s: string) { const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)); return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join(""); }
const ipOf = (req: Request) => (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() || "unknown";
async function tooMany(kind: string, ipHash: string, perHour: number) {
  const since = new Date(Date.now() - 3600_000).toISOString();
  const { count } = await db.from("glow_book_log").select("id", { count: "exact", head: true }).eq("kind", kind).eq("ip_hash", ipHash).gte("at", since);
  return (count || 0) >= perHour;
}
const logHit = (kind: string, ipHash: string, phone = "") => db.from("glow_book_log").insert({ kind, ip_hash: ipHash, phone: phone || null });

// ---------- admin ----------
async function isKarin(req: Request) {
  const token = (req.headers.get("Authorization") || "").replace("Bearer ", "");
  if (!token || token.startsWith("sb_")) return false;
  const { data: u } = await db.auth.getUser(token);
  const email = u?.user?.email?.toLowerCase(); if (!email) return false;
  if ((u?.user?.factors || []).some((f: any) => f.status === "verified")) {
    try { let b = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"); b += "=".repeat((4 - b.length % 4) % 4); if (JSON.parse(atob(b)).aal !== "aal2") return false; } catch { return false; }
  }
  const { data: fm } = await db.from("family_members").select("owner_id,role").eq("email", email).maybeSingle();
  return !!fm && fm.owner_id === "karin" && fm.role === "admin";
}
async function isAdmin(req: Request, adminHash: string | null, ipHash: string) {
  const t = req.headers.get("x-admin-token") || "";
  if (t.length >= 32 && adminHash) {
    if (await tooMany("admin_fail", ipHash, 10)) return false;
    if ((await sha(t)) === adminHash) return true;
    await logHit("admin_fail", ipHash);
    return false;
  }
  return await isKarin(req);
}

type Person = { id: string; name: string; hours: any; blocks: any[]; weekly: any[]; dates?: any; dates_only?: boolean; open_until?: string; push?: any[] };
async function loadPeople(S: any): Promise<Person[]> {
  const { data } = await db.from("glow_staff").select("id,name,value,active").eq("active", true).order("id");
  return [{ id: "rinat", name: "רינת", hours: S.hours, blocks: S.blocks || [], weekly: S.weekly || [], dates: S.dates || {}, dates_only: !!S.dates_only, open_until: S.open_until || "" },
    ...(data || []).map((r: any) => ({ id: r.id, name: r.name, ...sanitizeAvail(r.value || {}, {}) }))];
}
async function staffFrom(req: Request, ipHash: string) {
  const t = req.headers.get("x-staff-token") || "";
  if (t.length < 32 || (await tooMany("staff_fail", ipHash, 10))) return null;
  const { data } = await db.from("glow_staff").select("id,name,value,push").eq("token_hash", await sha(t)).eq("active", true).maybeSingle();
  if (!data) { await logHit("staff_fail", ipHash); return null; }
  return data as any;
}

// ---------- Google Calendar (through Karin's connection) ----------
async function vget(k: string) { const { data } = await db.from("os_vault").select("value").eq("key", k).maybeSingle(); return data?.value; }
async function accessToken(slot = "google"): Promise<string> {
  const g: any = await vget(slot);
  if (!g?.refresh_token) throw new Error("not_connected");
  if (g.access_token && g.expires_at > Date.now() + 60000) return g.access_token;
  const r = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: CID, client_secret: CSECRET, refresh_token: g.refresh_token, grant_type: "refresh_token" }) });
  const j = await r.json();
  if (!r.ok) { if (j.error === "invalid_grant") await db.from("os_vault").upsert({ key: slot, value: { ...g, broken: true }, updated_at: new Date().toISOString() }); throw new Error("google_token: " + (j.error_description || j.error)); }
  await db.from("os_vault").upsert({ key: slot, value: { ...g, access_token: j.access_token, expires_at: Date.now() + (j.expires_in || 3600) * 1000, broken: false }, updated_at: new Date().toISOString() });
  return j.access_token;
}
// Rinat: her own connection wins, otherwise Karin's connection to the calendar Rinat shared.
// An employee: only her own connection; without it she has no calendar (her hours and bookings still count).
// colour of new booking events in each person's Google calendar (Google colour ids: 10 = Basil / ריחן)
const EVENT_COLOR: Record<string, string> = { linoy: "10" };
const slotOf = (who: string) => who === "rinat" ? "google_glowcal" : "google_glowcal_" + who;
async function calSource(who = "rinat"): Promise<{ slot: string; own: boolean } | null> {
  const g: any = await vget(slotOf(who));
  if (g?.refresh_token && !g?.broken) return { slot: slotOf(who), own: true };
  return who === "rinat" ? { slot: "google", own: false } : null;
}
async function gcal(calId: string, path: string, init: RequestInit = {}, who = "rinat", onCal = "") {
  const src = await calSource(who);
  if (!src) throw new Error("not_connected");
  const t = await accessToken(src.slot);
  const r = await fetch(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(onCal || (src.own ? "primary" : calId))}/${path}`, { ...init, headers: { ...(init.headers || {}), Authorization: `Bearer ${t}`, "content-type": "application/json" } });
  const j = r.status === 204 ? {} : await r.json().catch(() => ({}));
  if (!r.ok) { const e: any = new Error(`google ${r.status}: ${String(j?.error?.message || "").slice(0, 200)}`); e.status = r.status; throw e; }
  return j;
}
type Busy = { s: number; e: number; id?: string; t?: string };
// All busy time in the calendar for a window. Events marked "free" (and cancelled ones) don't block.
// With her own connection, every calendar she owns or edits in her account counts (not only the main one) — when the
// connection includes permission to list them; otherwise only the main calendar.
async function ownCalendars(who: string): Promise<string[]> {
  const src = await calSource(who); if (!src?.own) return [""];
  try {
    const t = await accessToken(src.slot);
    const r = await fetch("https://www.googleapis.com/calendar/v3/users/me/calendarList?minAccessRole=writer&fields=items(id,primary,selected,hidden,deleted)", { headers: { Authorization: `Bearer ${t}` } });
    if (!r.ok) return [""];
    const j = await r.json();
    const ids = (j.items || []).filter((c: any) => !c.deleted && !c.hidden && (c.primary || c.selected !== false)).map((c: any) => c.primary ? "" : c.id);
    return ids.length ? ids : [""];
  } catch (_) { return [""]; }
}
async function calendarBusy(calId: string, t0: number, t1: number, who = "rinat"): Promise<{ busy: Busy[]; ids: Map<string, Busy>; role: string }> {
  const busy: Busy[] = []; const ids = new Map<string, Busy>(); let role = "";
  for (const onCal of await ownCalendars(who)) {
  let pageToken = "";
  for (let page = 0; page < 11; page++) {
    if (page === 10) throw new Error("calendar_too_large");
    const q = new URLSearchParams({ singleEvents: "true", orderBy: "startTime", timeMin: new Date(t0).toISOString(), timeMax: new Date(t1).toISOString(), maxResults: "2500", fields: "accessRole,nextPageToken,items(id,status,transparency,start,end,summary)" });
    if (pageToken) q.set("pageToken", pageToken);
    const c: any = await gcal(calId, `events?${q}`, {}, who, onCal);
    if (!onCal) role = c.accessRole || role;
    for (const ev of c.items || []) {
      if (ev.status === "cancelled") continue;
      const s = ev.start?.dateTime ? Date.parse(ev.start.dateTime) : ev.start?.date ? toUtc(ev.start.date, 0) : NaN;
      const e = ev.end?.dateTime ? Date.parse(ev.end.dateTime) : ev.end?.date ? toUtc(ev.end.date, 0) : NaN;
      if (!Number.isFinite(s) || !Number.isFinite(e) || e <= s) continue;
      const b = { s, e, id: ev.id, t: cleanText(ev.summary, 80) }; ids.set(ev.id, b);
      if (ev.transparency === "transparent") continue;
      busy.push(b);
    }
    pageToken = c.nextPageToken || ""; if (!pageToken) break;
  }
  }
  return { busy, ids, role };
}

// busy times in a person's own Google calendar for the coming weeks, with the event title (shown in the apps' calendar). Events this system
// wrote for its own bookings are left out (those are shown as bookings).
async function calBusyList(S: any, who: string, days = 45) {
  if (!(await calSource(who))) return { ok: false, connected: false, busy: [] as { s: string; e: string }[] };
  try {
    const t0 = Date.now() - 86400_000, c = await calendarBusy(S.calendar_id, t0, t0 + days * 86400_000, who);
    const { data: own } = await db.from("glow_bookings").select("gcal_event_id").eq("staff", who).not("gcal_event_id", "is", null).gte("ends_at", new Date(t0).toISOString());
    const mine = new Set((own || []).map((r: any) => r.gcal_event_id));
    return { ok: true, connected: true, busy: c.busy.filter((b) => !mine.has(b.id)).map((b) => ({ s: new Date(b.s).toISOString(), e: new Date(b.e).toISOString(), t: b.t || "" })) };
  } catch (_) { return { ok: false, connected: true, busy: [] }; }
}

// An employee's appointment is copied into Rinat's calendar too, titled with the employee's name. The copy is marked
// "free" in Google, so it never blocks Rinat's own time; it moves and disappears with the appointment.
async function mirrorCreate(S: any, b: any) {
  if (!b || (b.staff || "rinat") === "rinat" || b.gcal_mirror_id || !(await calSource("rinat"))) return;
  try {
    const { data: P } = await db.from("glow_staff").select("name").eq("id", b.staff).maybeSingle();
    const who = P?.name || b.staff;
    const ev: any = await gcal(S.calendar_id, "events", { method: "POST", body: JSON.stringify({
      summary: `${who}: ${b.name} ${b.phone} - ${b.service_name}`,
      description: `תור של ${who} שנקבע בזימון התורים.\nלקוחה: ${b.name}\nטלפון: ${b.phone}\nטיפול: ${b.service_name} (${b.duration_min} דק׳)\n\nהעתק בלבד: לא חוסם את הזמן שלך. הזזה וביטול — דרך האפליקציה.`,
      start: { dateTime: new Date(b.starts_at).toISOString(), timeZone: TZ }, end: { dateTime: new Date(b.ends_at).toISOString(), timeZone: TZ },
      transparency: "transparent", colorId: EVENT_COLOR[b.staff] || "10",
      extendedProperties: { private: { glow_mirror: b.id } }, reminders: { useDefault: false, overrides: [] } }) }, "rinat");
    await db.from("glow_bookings").update({ gcal_mirror_id: ev.id }).eq("id", b.id);
  } catch (err) { console.error("mirror create failed", (err as Error).message); }
}
async function mirrorDelete(S: any, b: any) {
  if (!b?.gcal_mirror_id) return;
  try { await gcal(S.calendar_id, `events/${encodeURIComponent(b.gcal_mirror_id)}`, { method: "DELETE" }, "rinat"); } catch (_) { /* already gone */ }
  await db.from("glow_bookings").update({ gcal_mirror_id: null }).eq("id", b.id);
}
async function mirrorMove(S: any, b: any, s: number, e: number) {
  if (!b?.gcal_mirror_id) return;
  try { await gcal(S.calendar_id, `events/${encodeURIComponent(b.gcal_mirror_id)}`, { method: "PATCH", body: JSON.stringify({ start: { dateTime: new Date(s).toISOString(), timeZone: TZ }, end: { dateTime: new Date(e).toISOString(), timeZone: TZ }, status: "confirmed" }) }, "rinat"); }
  catch (err) {
    // the copy is gone (deleted in Rinat's calendar): make a new one at the new time
    console.error("mirror move failed", (err as Error).message);
    if (![404, 410].includes((err as any).status)) return; // a passing error: the cron puts it right
    await db.from("glow_bookings").update({ gcal_mirror_id: null }).eq("id", b.id);
    const { data: nb } = await db.from("glow_bookings").select("id,name,phone,service_name,duration_min,starts_at,ends_at,staff,gcal_mirror_id").eq("id", b.id).maybeSingle();
    if (nb) await mirrorCreate(S, { ...nb, starts_at: new Date(s).toISOString(), ends_at: new Date(e).toISOString() });
  }
}
// cron: copies that are missing (older appointments, or Rinat connected later) are created; copies of cancelled ones removed
async function mirrorSync(S: any) {
  const now = new Date().toISOString(); let made = 0, removed = 0;
  const { data: gone } = await db.from("glow_bookings").select("id,gcal_mirror_id").neq("status", "confirmed").not("gcal_mirror_id", "is", null).limit(30);
  for (const b of gone || []) { await mirrorDelete(S, b); removed++; }
  const { data: miss } = await db.from("glow_bookings").select("id,name,phone,service_name,duration_min,starts_at,ends_at,staff,gcal_mirror_id").eq("status", "confirmed").neq("staff", "rinat").is("gcal_mirror_id", null).gt("ends_at", now).order("starts_at").limit(20);
  for (const b of miss || []) { await mirrorCreate(S, b); made++; }
  // every copy must sit at its appointment's time: a copy that drifted (a move that didn't reach Rinat's calendar)
  // is moved back into place, and one that was deleted from her calendar is made again
  let fixed = 0;
  const { data: live } = await db.from("glow_bookings").select("id,name,phone,service_name,duration_min,starts_at,ends_at,staff,gcal_mirror_id").eq("status", "confirmed").neq("staff", "rinat").not("gcal_mirror_id", "is", null).gt("ends_at", now).order("starts_at").limit(300);
  if (live?.length) {
    const t1 = Date.parse(live[live.length - 1].ends_at) + 86400_000;
    let have: any[] | null = null;
    try { have = ((await gcal(S.calendar_id, `events?${new URLSearchParams({ singleEvents: "true", showDeleted: "true", timeMin: new Date(Date.now() - 86400_000).toISOString(), timeMax: new Date(t1).toISOString(), maxResults: "2500", fields: "nextPageToken,items(id,status,start,end)" })}`, {}, "rinat")) as any); have = (have as any).nextPageToken ? null : ((have as any).items || []); } catch (_) { have = null; }
    if (have) {
      const byId = new Map<string, any>(); for (const c of have) byId.set(c.id, c);
      for (const b of live) {
        const c = byId.get(b.gcal_mirror_id), s = Date.parse(b.starts_at), e = Date.parse(b.ends_at);
        if (!c || c.status === "cancelled") { await mirrorDelete(S, b); await mirrorCreate(S, { ...b, gcal_mirror_id: null }); fixed++; }
        else if (Date.parse(c.start?.dateTime || "") !== s || Date.parse(c.end?.dateTime || "") !== e) { await mirrorMove(S, b, s, e); fixed++; }
      }
    }
  }
  return { made, removed, fixed };
}


// cron: work an employee puts straight into her own Google calendar (a client she booked herself) is copied
// into Rinat's calendar too, in the employee's colour and marked "free", so Rinat sees the whole clinic in one place.
// Each copy remembers its source event (glow_src / glow_ext); a moved or renamed source updates the copy, a deleted one
// removes it. Appointments made in the system already have their own copy (mirrorCreate) and are skipped here.
async function mirrorExternal(S: any) {
  let made = 0, moved = 0, removed = 0;
  if (!(await calSource("rinat"))) return { made, moved, removed };
  const people = (await loadPeople(S)).filter((p) => p.id !== "rinat");
  const t0 = Date.now() - 3600_000, t1 = Date.now() + 60 * 86400_000;
  for (const P of people) {
    if (!(await calSource(P.id))) continue;
    let src: Awaited<ReturnType<typeof calendarBusy>>;
    try { src = await calendarBusy(S.calendar_id, t0, t1, P.id); } catch (_) { continue; }
    const { data: rows } = await db.from("glow_bookings").select("gcal_event_id").eq("staff", P.id).not("gcal_event_id", "is", null).gt("ends_at", new Date(t0).toISOString());
    const sys = new Set((rows || []).map((r: any) => r.gcal_event_id));
    // only work: a treatment in the title (לייזר, הסרת שיער…) or a client's phone number. Personal plans stay hers.
    const isWork = (t = "") => /לייזר|הסרת\s*שיער|בית\s*שחי|מפשעות|גוף\s*מלא|חצי\s*גוף|שפם|0\d{1,2}[-\s]?\d{3}[-\s]?\d{4}/.test(t);
    const want = src.busy.filter((b) => b.id && !sys.has(b.id) && isWork(b.t));
    const q = new URLSearchParams({ privateExtendedProperty: `glow_src=${P.id}`, singleEvents: "true", timeMin: new Date(t0).toISOString(), timeMax: new Date(t1).toISOString(), maxResults: "2500", fields: "items(id,start,end,summary,extendedProperties)" });
    let have: any[] = [];
    try { have = ((await gcal(S.calendar_id, `events?${q}`, {}, "rinat")) as any).items || []; } catch (_) { continue; }
    const byExt = new Map<string, any>(); for (const c of have) { const k = c.extendedProperties?.private?.glow_ext; if (k) byExt.set(k, c); }
    for (const b of want) {
      const summary = `${P.name}: ${b.t || "תפוס"}`, c = byExt.get(b.id!); byExt.delete(b.id!);
      const start = { dateTime: new Date(b.s).toISOString(), timeZone: TZ }, end = { dateTime: new Date(b.e).toISOString(), timeZone: TZ };
      try {
        if (!c) {
          await gcal(S.calendar_id, "events", { method: "POST", body: JSON.stringify({ summary, start, end, transparency: "transparent", colorId: EVENT_COLOR[P.id] || "10",
            description: `מהיומן של ${P.name}. העתק בלבד: לא חוסם את הזמן שלך, ומתעדכן לבד כשהיא משנה אצלה.`,
            extendedProperties: { private: { glow_src: P.id, glow_ext: b.id } }, reminders: { useDefault: false, overrides: [] } }) }, "rinat");
          made++;
        } else if (Date.parse(c.start?.dateTime || "") !== b.s || Date.parse(c.end?.dateTime || "") !== b.e || c.summary !== summary) {
          await gcal(S.calendar_id, `events/${encodeURIComponent(c.id)}`, { method: "PATCH", body: JSON.stringify({ summary, start, end }) }, "rinat");
          moved++;
        }
      } catch (err) { console.error("external mirror failed", (err as Error).message); }
    }
    for (const c of byExt.values()) { try { await gcal(S.calendar_id, `events/${encodeURIComponent(c.id)}`, { method: "DELETE" }, "rinat"); removed++; } catch (_) { /* already gone */ } }
  }
  return { made, moved, removed };
}

// Every few minutes (from the cron): an appointment whose event was deleted from that person's Google calendar is
// cancelled here too, so its time is free again; an event that was moved moves the appointment. Rinat (and the
// employee, for her own) gets a notification.
async function syncCalendars(S: any) {
  const now = Date.now(), out: any = {};
  for (const P of await loadPeople(S)) {
    if (!(await calSource(P.id))) continue;
    const { data: rows } = await db.from("glow_bookings").select("id,name,service_name,starts_at,ends_at,gcal_event_id,gcal_mirror_id").eq("status", "confirmed").eq("staff", P.id).not("gcal_event_id", "is", null).gt("ends_at", new Date(now).toISOString()).order("starts_at").limit(300);
    if (!rows?.length) continue;
    let cal: Awaited<ReturnType<typeof calendarBusy>>;
    try { cal = await calendarBusy(S.calendar_id, now - 3600_000, Date.parse(rows[rows.length - 1].ends_at) + 86400_000, P.id); } catch (_) { out[P.id] = "calendar_error"; continue; }
    let cancelled = 0, moved = 0;
    for (const r of rows) {
      const ev = cal.ids.get(r.gcal_event_id), s = Date.parse(r.starts_at), e = Date.parse(r.ends_at);
      if (!ev) {
        const { data: done } = await db.from("glow_bookings").update({ status: "cancelled", cancelled_by: "calendar", updated_at: new Date().toISOString() }).eq("id", r.id).eq("status", "confirmed").select("id");
        if (done?.length) {
          cancelled++;
          await mirrorDelete(S, r);
          const when = whenText(s);
          await notifyRinat(S, `בוטל ביומן: ${r.name} · ${when}`, `התור של ${r.name} (${r.service_name}, ${when}) נמחק מהיומן${P.id !== "rinat" ? " של " + P.name : ""}, ולכן בוטל גם בזימון התורים. השעה פנויה שוב לקביעה.`, `🗓 בוטל ביומן: ${r.name}`, `${r.service_name} · ${when} · השעה פנויה שוב`);
          if (P.id !== "rinat") await notifyStaff(P.id, `🗓 בוטל: ${r.name}`, `${r.service_name} · ${when} · השעה פנויה שוב`);
        }
      } else if (ev.s !== s || ev.e !== e) {
        moved++;
        await mirrorMove(S, r, ev.s, ev.e);
        await db.from("glow_bookings").update({ starts_at: new Date(ev.s).toISOString(), ends_at: new Date(ev.e).toISOString(), busy: `[${new Date(ev.s).toISOString()},${new Date(ev.e).toISOString()})`, updated_at: new Date().toISOString() }).eq("id", r.id).then(() => {}, () => {});
      }
    }
    out[P.id] = { checked: rows.length, cancelled, moved };
  }
  return out;
}

// Add an appointment by hand (made by phone or in person): Rinat for herself or any employee, an employee for herself.
// It is a normal appointment from then on — her calendar, the copy in Rinat's, reminders, the client's link.
async function addManual(S: any, body: any, by: string, onlyStaff = "") {
  const svc = (S.services || []).find((x: Svc) => x.id === String(body.service || ""));
  if (!svc) return { error: "service", status: 400 };
  const staffId = onlyStaff || String(body.staff || "rinat");
  if (!STAFF_IDS.test(staffId)) return { error: "staff", status: 400 };
  const people = await loadPeople(S), P = people.find((x) => x.id === staffId);
  if (!P) return { error: "staff", status: 400 };
  const name = normName(body.name), phone = normPhone(body.phone);
  if (name.length < 2) return { error: "name", status: 400 };
  if (!phone) return { error: "phone", status: 400 };
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})$/.exec(String(body.start || "")); if (!m || !isDate(m[1])) return { error: "bad_time", status: 400 };
  const min = clampInt(body.min, 5, 600, svc.min);
  const s = toUtc(m[1], hm(m[2])), e = s + min * 60000;
  if (s < Date.now() - 60 * 60000) return { error: "past", status: 400 };
  const lc = await laserClash(S, svc, s, e); if (lc) return lc; // never overridable: there is one machine
  if (!body.force && await calSource(staffId)) {
    try {
      const c = await calendarBusy(S.calendar_id, s - 86400_000, e + 86400_000, staffId);
      const clash = c.busy.find((x) => x.s < e && x.e > s);
      if (clash) return { error: "busy", status: 409, clash: { from: minStr(local(clash.s).min), to: minStr(local(clash.e).min), title: clash.t || "" } };
    } catch (_) { /* calendar unreachable: the database rule still prevents double booking */ }
  }
  const cancel_token = crypto.randomUUID().replace(/-/g, "") + crypto.randomUUID().replace(/-/g, "");
  const { data: row, error } = await db.from("glow_bookings").insert({ service_id: svc.id, service_name: svc.name, duration_min: min, price: svc.price, starts_at: new Date(s).toISOString(), ends_at: new Date(e).toISOString(),
    busy: `[${new Date(s).toISOString()},${new Date(e).toISOString()})`, name, phone, cancel_token, staff: staffId, created_by: by }).select("id").single();
  if (error) return { error: String(error.code) === "23P01" ? "taken" : "save", status: 409 };
  let calendar = false;
  if (await calSource(staffId)) {
    try {
      const ev: any = await gcal(S.calendar_id, "events", { method: "POST", body: JSON.stringify({
        summary: `${name} ${phone} - ${svc.name}`,
        description: `נקבע ידנית באפליקציה (${by === "rinat" ? "רינת" : P.name}).\nלקוחה: ${name}\nטלפון: ${phone}\nטיפול: ${svc.name} (${min} דק׳)${staffId !== "rinat" ? `\nאצל: ${P.name}` : ""}`,
        start: { dateTime: new Date(s).toISOString(), timeZone: TZ }, end: { dateTime: new Date(e).toISOString(), timeZone: TZ },
        extendedProperties: { private: { glow_booking: row.id } }, reminders: { useDefault: false, overrides: [{ method: "popup", minutes: 1440 }, { method: "popup", minutes: 30 }] }, ...(EVENT_COLOR[staffId] ? { colorId: EVENT_COLOR[staffId] } : {}) }) }, staffId);
      await db.from("glow_bookings").update({ gcal_event_id: ev.id }).eq("id", row.id); calendar = true;
    } catch (err) { console.error("manual calendar insert failed", (err as Error).message); }
  }
  if (staffId !== "rinat") await mirrorCreate(S, { id: row.id, name, phone, service_name: svc.name, duration_min: min, starts_at: new Date(s).toISOString(), ends_at: new Date(e).toISOString(), staff: staffId });
  const when = whenText(s);
  if (by !== "rinat") await notifyRinat(S, `תור נוסף ידנית: ${name} · ${when}`, `${P.name} הוסיפה תור: ${name} (${svc.name}), ${when}.`, `➕ ${P.name} הוסיפה תור: ${name}`, `${svc.name} · ${when}`);
  else if (staffId !== "rinat") await notifyStaff(staffId, `🗓 תור חדש: ${name}`, `${svc.name} · ${when} (נקבע ע״י רינת)`);
  return { ok: true, id: row.id, calendar, when, name, phone, service: svc.name, staff: P.name, staff_id: staffId, link: `${PAGE}?c=${cancel_token}`, business: S.business, address: S.address || "" };
}

// Move an appointment to another date/time (Rinat for any appointment, an employee for her own). The person moving it
// decides, so working hours don't limit it; another appointment of the same person at that time does (database rule),
// and so does an event in her Google calendar unless she confirms (force). Her calendar event moves with it, and the
// reminders start over for the new time.
async function moveBooking(S: any, id: string, start: string, force: boolean, by: string, onlyStaff = "") {
  if (!/^[0-9a-f-]{36}$/.test(id)) return { error: "not_found", status: 404 };
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})$/.exec(String(start || "")); if (!m || !isDate(m[1])) return { error: "bad_time", status: 400 };
  const { data: b } = await db.from("glow_bookings").select("id,name,phone,service_id,service_name,duration_min,starts_at,ends_at,staff,gcal_event_id,gcal_mirror_id,status,cancel_token").eq("id", id).maybeSingle();
  if (!b || b.status !== "confirmed") return { error: "not_found", status: 404 };
  if (onlyStaff && b.staff !== onlyStaff) return { error: "forbidden", status: 403 };
  const s = toUtc(m[1], hm(m[2])), e = s + b.duration_min * 60000;
  if (s < Date.now() - 5 * 60000) return { error: "past", status: 400 };
  const lc = await laserClash(S, { id: b.service_id, name: b.service_name }, s, e, b.id, b.gcal_event_id || ""); if (lc) return lc;
  if (!force && await calSource(b.staff)) {
    try {
      const c = await calendarBusy(S.calendar_id, s - 86400_000, e + 86400_000, b.staff);
      const clash = c.busy.find((x) => x.id !== b.gcal_event_id && x.s < e && x.e > s);
      if (clash) return { error: "busy", status: 409, clash: { from: minStr(local(clash.s).min), to: minStr(local(clash.e).min), title: clash.t || "" } };
    } catch (_) { /* calendar unreachable: the database rule still prevents double booking */ }
  }
  const { error } = await db.from("glow_bookings").update({ starts_at: new Date(s).toISOString(), ends_at: new Date(e).toISOString(), busy: `[${new Date(s).toISOString()},${new Date(e).toISOString()})`, reminders: {}, attend_confirmed_at: null, updated_at: new Date().toISOString() }).eq("id", id).eq("status", "confirmed");
  if (error) return { error: String(error.code) === "23P01" ? "taken" : "server", status: 409 };
  let calendar = false;
  await mirrorMove(S, b, s, e);
  if (b.gcal_event_id) { try { await gcal(S.calendar_id, `events/${encodeURIComponent(b.gcal_event_id)}`, { method: "PATCH", body: JSON.stringify({ start: { dateTime: new Date(s).toISOString(), timeZone: TZ }, end: { dateTime: new Date(e).toISOString(), timeZone: TZ }, status: "confirmed" }) }, b.staff); calendar = true; } catch (err) { console.error("calendar move failed", (err as Error).message); } }
  const was = whenText(Date.parse(b.starts_at)), now = whenText(s);
  await db.from("glow_book_log").insert({ kind: "move:" + id + ":" + by });
  if (by !== "rinat") await notifyRinat(S, `תור הוזז: ${b.name} · ${now}`, `${b.name} (${b.service_name}) הוזז מ${was} ל${now}.`, `🔁 תור הוזז: ${b.name}`, `${b.service_name} · ${now} (במקום ${was})`);
  else if (b.staff !== "rinat") await notifyStaff(b.staff, `🔁 תור הוזז: ${b.name}`, `${b.service_name} · ${now} (במקום ${was})`);
  return { ok: true, calendar, when: now, was, name: b.name, phone: b.phone, service: b.service_name, link: `${PAGE}?c=${b.cancel_token}` };
}



// Rinat hands an appointment to someone else (same time, same client): the event leaves the old person's calendar
// (and Rinat's copy), lands in the new person's calendar (and a copy for Rinat), and both are told.
async function reassignBooking(S: any, id: string, to: string, force: boolean) {
  if (!/^[0-9a-f-]{36}$/.test(id) || !STAFF_IDS.test(to)) return { error: "bad", status: 400 };
  const { data: b } = await db.from("glow_bookings").select("id,name,phone,service_id,service_name,duration_min,starts_at,ends_at,staff,gcal_event_id,gcal_mirror_id,status,cancel_token").eq("id", id).maybeSingle();
  if (!b || b.status !== "confirmed") return { error: "not_found", status: 404 };
  const from = b.staff || "rinat"; if (from === to) return { ok: true, same: true };
  const people = await loadPeople(S), P = people.find((x) => x.id === to), Q = people.find((x) => x.id === from);
  if (!P) return { error: "staff", status: 400 };
  const s = Date.parse(b.starts_at), e = Date.parse(b.ends_at);
  if (!force && await calSource(to)) {
    try {
      const c = await calendarBusy(S.calendar_id, s - 86400_000, e + 86400_000, to);
      const clash = c.busy.find((x) => x.s < e && x.e > s);
      if (clash) return { error: "busy", status: 409, clash: { from: minStr(local(clash.s).min), to: minStr(local(clash.e).min), title: clash.t || "" } };
    } catch (_) { /* the database rule still prevents double booking */ }
  }
  const { error } = await db.from("glow_bookings").update({ staff: to, gcal_event_id: null, updated_at: new Date().toISOString() }).eq("id", id);
  if (error) return { error: String(error.code) === "23P01" ? "taken" : "server", status: 409 };
  if (b.gcal_event_id && await calSource(from)) { try { await gcal(S.calendar_id, `events/${encodeURIComponent(b.gcal_event_id)}`, { method: "DELETE" }, from); } catch (_) { /* already gone */ } }
  await mirrorDelete(S, b);
  let calendar = false;
  if (await calSource(to)) {
    try {
      const ev: any = await gcal(S.calendar_id, "events", { method: "POST", body: JSON.stringify({
        summary: `${b.name} ${b.phone} - ${b.service_name}`,
        description: `הועבר מ${Q?.name || from} אל ${P.name}.\nלקוחה: ${b.name}\nטלפון: ${b.phone}\nטיפול: ${b.service_name} (${b.duration_min} דק׳)`,
        start: { dateTime: new Date(s).toISOString(), timeZone: TZ }, end: { dateTime: new Date(e).toISOString(), timeZone: TZ },
        extendedProperties: { private: { glow_booking: id } }, reminders: { useDefault: false, overrides: [{ method: "popup", minutes: 1440 }, { method: "popup", minutes: 30 }] }, ...(EVENT_COLOR[to] ? { colorId: EVENT_COLOR[to] } : {}) }) }, to);
      await db.from("glow_bookings").update({ gcal_event_id: ev.id }).eq("id", id); calendar = true;
    } catch (err) { console.error("reassign calendar insert failed", (err as Error).message); }
  }
  if (to !== "rinat") await mirrorCreate(S, { ...b, staff: to, gcal_mirror_id: null });
  const when = whenText(s);
  await db.from("glow_book_log").insert({ kind: `reassign:${id}:${from}>${to}` });
  if (from !== "rinat") await notifyStaff(from, `↪️ תור הועבר: ${b.name}`, `${b.service_name} · ${when} עבר ל${P.name}`);
  if (to !== "rinat") await notifyStaff(to, `🗓 תור עבר אלייך: ${b.name}`, `${b.service_name} · ${when}`);
  return { ok: true, calendar, when, name: b.name, from: Q?.name || from, to: P.name };
}

// ---------- the laser machine ----------
// There is one laser machine: two laser treatments can't run at the same time, even with different people
// (laser for Linoy + spray tan for Rinat at the same hour is fine). A laser appointment is either a booking
// in the system, or an event in anyone's Google calendar whose title says "לייזר".
const isLaser = (svc: { id?: string; cat?: string; name?: string } | null | undefined) => !!svc && (/^laser/.test(String(svc.id || "")) || /לייזר/.test(`${svc.cat || ""} ${svc.name || ""}`));
const STAFF_NAME: Record<string, string> = { rinat: "רינת" };
async function laserBusy(S: any, t0: number, t1: number, skipId = ""): Promise<(Busy & { who: string; staff: string })[]> {
  const people = await loadPeople(S);
  const nameOf = (id: string) => people.find((p) => p.id === id)?.name || STAFF_NAME[id] || id;
  const { data: rows } = await db.from("glow_bookings").select("id,service_id,service_name,staff,starts_at,ends_at,gcal_event_id").eq("status", "confirmed").gte("ends_at", new Date(t0).toISOString()).lte("starts_at", new Date(t1).toISOString());
  const out: (Busy & { who: string; staff: string })[] = [];
  const known = new Set<string>();
  for (const r of rows || []) {
    if (r.gcal_event_id) known.add(r.gcal_event_id);
    if (r.id === skipId || !isLaser({ id: r.service_id, name: r.service_name })) continue;
    out.push({ s: Date.parse(r.starts_at), e: Date.parse(r.ends_at), who: nameOf(r.staff), staff: r.staff, t: r.service_name });
  }
  for (const P of people) {
    if (!(await calSource(P.id))) continue;
    try {
      const c = await calendarBusy(S.calendar_id, t0, t1, P.id);
      for (const b of c.busy) if (!known.has(b.id || "") && /לייזר/.test(b.t || "")) out.push({ ...b, who: P.name, staff: P.id });
    } catch (_) { /* that calendar is unreachable: the bookings above still count */ }
  }
  return out;
}
async function laserClash(S: any, svc: any, s: number, e: number, skipId = "", skipEvent = "") {
  if (!isLaser(svc)) return null;
  const c = (await laserBusy(S, s - 6 * 3600_000, e + 6 * 3600_000, skipId)).find((x) => x.id !== skipEvent && x.s < e && x.e > s);
  return c ? { error: "machine", status: 409, clash: { who: c.who, from: minStr(local(c.s).min), to: minStr(local(c.e).min), title: c.t || "" } } : null;
}

// ---------- availability ----------
// free start times for one person: her hours − her blocks − her calendar − her bookings
async function availabilityOne(S: any, P: Person, svc: Svc, first: string, nDays: number, extraBusy: Busy[] = []) {
  const now = Date.now();
  const today = local(now).date;
  const t0 = toUtc(first, 0), t1 = toUtc(addDays(first, nDays), 0);
  let cal: Awaited<ReturnType<typeof calendarBusy>> | null = null; let calError = "";
  const hasCal = !!(await calSource(P.id));
  if (hasCal) { try { cal = await calendarBusy(S.calendar_id, t0 - 86400_000, t1 + 86400_000, P.id); } catch (e) { calError = String((e as Error).message || e); } }
  const { data: rows } = await db.from("glow_bookings").select("id,starts_at,ends_at,gcal_event_id").eq("status", "confirmed").eq("staff", P.id).gte("ends_at", new Date(t0 - 86400_000).toISOString()).lte("starts_at", new Date(t1 + 86400_000).toISOString());
  const busy: Busy[] = cal ? [...cal.busy, ...extraBusy] : [...extraBusy];
  for (const r of rows || []) {
    const s = Date.parse(r.starts_at), e = Date.parse(r.ends_at);
    if (cal && r.gcal_event_id) {
      const ev = cal.ids.get(r.gcal_event_id);
      // Rinat deleted or moved the event in her calendar → the calendar wins, and the booking record follows it
      if (!ev) { await db.from("glow_bookings").update({ status: "cancelled", cancelled_by: "calendar", updated_at: new Date().toISOString() }).eq("id", r.id).eq("status", "confirmed"); continue; }
      if (ev.s !== s || ev.e !== e) await db.from("glow_bookings").update({ starts_at: new Date(ev.s).toISOString(), ends_at: new Date(ev.e).toISOString(), busy: `[${new Date(ev.s).toISOString()},${new Date(ev.e).toISOString()})`, updated_at: new Date().toISOString() }).eq("id", r.id).then(() => {}, () => {});
      continue; // already counted from the calendar
    }
    busy.push({ s, e });
  }
  const buf = S.buffer_min * 60000, dur = svc.min * 60000, earliest = now + S.lead_min * 60000;
  const days: { date: string; times: string[] }[] = [];
  for (let i = 0; i < nDays; i++) {
    const date = addDays(first, i); if (date < today) continue;
    if (date > (P.open_until || addDays(today, S.horizon_days - 1))) continue;
    const wd = weekday(date); const h = P.dates?.[date] || (P.dates_only ? null : P.hours?.[wd]);
    const times: string[] = [];
    if (h?.on) {
      const open = hm(h.from), close = hm(h.to);
      const closed: [number, number][] = [];
      for (const b of P.blocks || []) if (date >= b.from_date && date <= b.to_date) closed.push(b.all_day ? [0, 1440] : [hm(b.from), hm(b.to)]);
      for (const b of P.weekly || []) if (b.wd === wd) closed.push([hm(b.from), hm(b.to)]);
      for (let m = open; m + svc.min <= close; m += S.step_min) {
        if (closed.some(([a, z]) => m < z && m + svc.min > a)) continue;
        const s = toUtc(date, m), e = s + dur;
        if (s < earliest) continue;
        if (busy.some((b) => s < b.e + buf && e + buf > b.s)) continue;
        times.push(minStr(m));
      }
    }
    days.push({ date, times });
  }
  // an employee without a connected calendar is planned by her hours alone; a calendar that errors closes her times
  return { days, calOk: hasCal ? !!cal : true, calError, role: cal?.role || "" };
}
// all people who do this treatment, merged: per date each free time and who is free then (in order of preference)
async function availability(S: any, svc: Svc, opts: { from?: string; days?: number; people?: Person[] } = {}) {
  const today = local(Date.now()).date;
  const first = opts.from || today;
  const people = opts.people || await loadPeople(S);
  // as far ahead as the latest "open until" of anyone (each person is still cut at her own date)
  const lastOpen = people.map((p) => p.open_until || addDays(today, S.horizon_days - 1)).sort().pop() || addDays(today, S.horizon_days - 1);
  const nDays = opts.days ?? Math.min(180, Math.max(1, Math.round((toUtc(lastOpen, 0) - toUtc(first, 0)) / 86400_000) + 1));
  const base = svc.staff?.length ? svc.staff : ["rinat"];
  const extra = (svc.staff_extra || []).filter((x) => !base.includes(x.id) && x.to >= first && x.from <= addDays(first, nDays));
  const ids = [...base, ...extra.map((x) => x.id).filter((id, i, a) => a.indexOf(id) === i)];
  const who = ids.map((id) => people.find((p) => p.id === id)).filter(Boolean) as Person[];
  // a person who is only an extra for this treatment counts only inside her date ranges
  const inRange = (id: string, date: string) => base.includes(id) || extra.some((x) => x.id === id && date >= x.from && date <= x.to);
  let machine: Busy[] = [];
  if (isLaser(svc)) { const t0 = toUtc(first, 0); machine = await laserBusy(S, t0 - 86400_000, toUtc(addDays(first, nDays), 0) + 86400_000); }
  const res = await Promise.all(who.map((P) => availabilityOne(S, P, svc, first, nDays, machine)));
  const ok = who.filter((_, i) => res[i].calOk);
  const days: { date: string; times: string[]; by: Record<string, string[]> }[] = [];
  for (let i = 0; i < nDays; i++) {
    const date = addDays(first, i); if (date < today) continue;
    const by: Record<string, string[]> = {};
    who.forEach((P, k) => { if (!res[k].calOk || !inRange(P.id, date)) return; for (const t of res[k].days.find((d) => d.date === date)?.times || []) (by[t] ||= []).push(P.id); });
    days.push({ date, times: Object.keys(by).sort(), by });
  }
  const rinat = res[who.findIndex((P) => P.id === "rinat")];
  return { days, calOk: ok.length > 0, calError: res.map((r) => r.calError).filter(Boolean).join("; "), role: rinat?.role || "" };
}

// ---------- notifications ----------
async function sendMail(to: string, subject: string, text: string) {
  const t = await accessToken();
  const b64 = (s: string) => btoa(String.fromCharCode(...new TextEncoder().encode(s)));
  const raw = [`To: ${to}`, `Subject: =?UTF-8?B?${b64(subject)}?=`, "MIME-Version: 1.0", "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64", "", b64(text)].join("\r\n");
  const r = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", { method: "POST", headers: { Authorization: `Bearer ${t}`, "content-type": "application/json" }, body: JSON.stringify({ raw: b64(raw).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "") }) });
  if (!r.ok) throw new Error("mail " + r.status);
}
async function sendWa(phone: string, text: string) {
  if (!GREEN_ID || !GREEN_TOKEN || !phone) return false;
  const r = await fetch(`https://api.green-api.com/waInstance${GREEN_ID}/sendMessage/${GREEN_TOKEN}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chatId: `972${phone.slice(1)}@c.us`, message: text }) });
  return r.ok;
}
// ---------- phone notifications (web push) ----------
let pushReady: Promise<string> | null = null;
function pushInit(): Promise<string> {
  if (!pushReady) pushReady = (async () => {
    const { data: cfg } = await db.rpc("push_config");
    if (!cfg?.pub || !cfg?.priv) throw new Error("no_push_config");
    webpush.setVapidDetails("https://glow.goldchain-ai.com", cfg.pub, cfg.priv);
    return cfg.pub as string;
  })();
  return pushReady;
}
const validSub = (x: any) => x && typeof x.endpoint === "string" && /^https:\/\//.test(x.endpoint) && x.endpoint.length < 1000 && x.keys && typeof x.keys.p256dh === "string" && typeof x.keys.auth === "string" && x.keys.p256dh.length < 200 && x.keys.auth.length < 100
  ? { endpoint: x.endpoint, keys: { p256dh: x.keys.p256dh, auth: x.keys.auth } } : null;
async function pushTo(sub: any, title: string, body: string, url: string, tag = ""): Promise<"ok" | "gone" | "fail"> {
  try {
    await pushInit();
    await webpush.sendNotification(sub, JSON.stringify({ title, body, url, tag }), { TTL: 86400, urgency: "high" });
    return "ok";
  } catch (e) { const c = (e as any)?.statusCode; return c === 404 || c === 410 ? "gone" : "fail"; }
}
// Rinat hears about every new, cancelled or confirmed appointment on her phone; email only when no phone is subscribed.
async function notifyRinat(S: any, subject: string, text: string, title = "", short = "") {
  const out: any = {};
  const { data } = await db.from("glow_book_settings").select("admin_push").eq("id", "main").maybeSingle();
  const subs: any[] = Array.isArray(data?.admin_push) ? data!.admin_push : [];
  const keep: any[] = [];
  for (const sub of subs) { const r = await pushTo(sub, title || subject, short || text, "/admin.html", "glow-admin"); if (r === "ok") out.push = (out.push || 0) + 1; if (r !== "gone") keep.push(sub); }
  if (keep.length !== subs.length) await db.from("glow_book_settings").update({ admin_push: keep }).eq("id", "main");
  if (!out.push && S.notify_email) { try { await sendMail(S.notify_email, subject, text); out.mail = true; } catch (e) { out.error = String((e as Error).message || e).slice(0, 120); } }
  return out;
}

// an employee hears about her own appointments on her phone (if she turned notifications on in her app)
async function notifyStaff(id: string, title: string, short: string) {
  if (!id || id === "rinat") return null;
  const { data } = await db.from("glow_staff").select("push").eq("id", id).maybeSingle();
  const subs: any[] = Array.isArray(data?.push) ? data!.push : []; const keep: any[] = []; let n = 0;
  for (const sub of subs) { const r = await pushTo(sub, title, short, "/staff.html", "glow-staff"); if (r === "ok") n++; if (r !== "gone") keep.push(sub); }
  if (keep.length !== subs.length) await db.from("glow_staff").update({ push: keep }).eq("id", id);
  return n;
}

const depositFor = (S: any, s: Svc) => !S.deposit_on || (!S.bit_phone && !S.bit_url && !S.paybox_url) ? 0 : (s.deposit != null ? s.deposit : (S.deposit_amount || 0));
const publicServices = (S: any) => (S.services || []).filter((s: Svc) => s.on).map((s: Svc) => ({ id: s.id, cat: s.cat, name: s.name, min: s.min, price: S.show_prices ? s.price : null, deposit: depositFor(S, s), prep: s.prep || "", prep_img: s.prep_img || "" }));

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "method" }, 405);
  let body: any = {}; try { body = await req.json(); } catch { return json({ error: "bad_json" }, 400); }
  const mode = String(body.mode || "");
  const ipHash = await sha("glow:" + ipOf(req));
  const { S, adminHash, botHash } = await loadSettings();
  const admin = (mode.startsWith("admin_") || body.preview) ? await isAdmin(req, adminHash, ipHash) : false;
  const open = !!S.live || (admin && !!body.preview);

  try {
    // ---- public ----
    if (mode === "config") {
      let vapid = ""; try { vapid = await pushInit(); } catch (_) { /* no push */ }
      const terms = open && S.terms ? S.terms : "";
      return json({ vapid, terms, terms_ver: terms ? (await sha(terms)).slice(0, 12) : "", deposit_default: S.deposit_amount || 0, open, business: S.business, address: S.address, whatsapp: S.whatsapp ? "972" + S.whatsapp.slice(1) : "", services: open ? publicServices(S) : [], cancel_hours: S.cancel_hours, pay: open ? { bit: S.bit_phone || "", bit_url: S.bit_url || "", paybox: S.paybox_url || "" } : null });
    }
    if (mode === "slots") {
      if (!open) return json({ error: "closed" }, 403);
      if (await tooMany("slots", ipHash, 240)) return json({ error: "rate" }, 429);
      await logHit("slots", ipHash);
      const svc = (S.services || []).find((s: Svc) => s.on && s.id === body.service);
      if (!svc) return json({ error: "service" }, 400);
      const a = await availability(S, svc);
      if (!a.calOk) return json({ error: "calendar" }, 503); // never show hours we can't check against the calendar
      // show only part of the free times per day (spread over the day, stable per date) so the diary doesn't look empty
      const n = S.show_per_day || 0;
      const thin = (t: string[], seed: string) => {
        if (!n || t.length <= n) return t;
        // always the first and the last free time of the day (mornings and evenings stay visible), the rest spread
        // evenly between them with a small shift that stays the same for that date
        let h = 0; for (const c of seed) h = (h * 31 + c.charCodeAt(0)) >>> 0;
        const out = new Set<number>([0, t.length - 1]);
        for (let i = 1; i < n - 1; i++) {
          const base = (i * (t.length - 1)) / (n - 1), jit = ((h >> (i * 3)) % 3) - 1;
          out.add(Math.min(t.length - 2, Math.max(1, Math.round(base) + jit)));
        }
        return [...out].sort((x, y) => x - y).map((i) => t[i]);
      };
      return json({ days: a.days.filter((d) => d.times.length).map((d) => ({ date: d.date, times: thin(d.times, d.date + svc.id) })) });
    }
    if (mode === "book") {
      if (!open) return json({ error: "closed" }, 403);
      if (body.website) return json({ ok: true }); // hidden field only bots fill
      if (await tooMany("book", ipHash, 6)) return json({ error: "rate" }, 429);
      const svc: Svc = (S.services || []).find((s: Svc) => s.on && s.id === body.service);
      const name = normName(body.name), phone = normPhone(body.phone);
      const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})$/.exec(String(body.start || ""));
      if (!svc) return json({ error: "service" }, 400);
      if (name.length < 2) return json({ error: "name" }, 400);
      if (!phone) return json({ error: "phone" }, 400);
      if (!m || !isDate(m[1])) return json({ error: "start" }, 400);
      if (S.terms && body.terms_ok !== true) return json({ error: "terms" }, 400);
      const termsVer = S.terms ? (await sha(S.terms)).slice(0, 12) : null;
      const depAmount = depositFor(S, svc);
      const depMethod = String(body.deposit_method || "");
      if (depAmount > 0 && (body.deposit_paid !== true || !((depMethod === "bit" && (S.bit_phone || S.bit_url)) || (depMethod === "paybox" && S.paybox_url)))) return json({ error: "deposit" }, 400);
      const deposit = depAmount > 0 ? { amount: depAmount, method: depMethod, status: "claimed", at: new Date().toISOString() } : null;
      const depText = deposit ? `\nמקדמה: ${deposit.amount} ₪ ב${deposit.method === "bit" ? "ביט" : "פייבוקס"} — הלקוחה סימנה ששילמה, לבדוק שהתקבל` : "";
      await logHit("book", ipHash, phone);
      const date = m[1], time = `${m[2]}:${m[3]}`;
      const today = local(Date.now()).date;
      // each person's own open_until (or the rolling horizon) is enforced by availability() below
      if (date < today || date > addDays(today, 180)) return json({ error: "taken" }, 409);
      const { count } = await db.from("glow_bookings").select("id", { count: "exact", head: true }).eq("phone", phone).eq("status", "confirmed").gte("starts_at", new Date().toISOString());
      if ((count || 0) >= S.max_per_phone) return json({ error: "too_many" }, 409);
      // check again against the live calendars at the moment of booking, and pick who does it
      const people = await loadPeople(S);
      const a = await availability(S, svc, { from: date, days: 1, people });
      if (!a.calOk) return json({ error: "calendar" }, 503);
      const free = a.days[0]?.by[time] || [];
      if (!free.length) return json({ error: "taken" }, 409);
      const staffId = free[0], P = people.find((x) => x.id === staffId)!;
      const multi = (svc.staff || []).length > 1 || (svc.staff_extra || []).length > 0 || staffId !== "rinat";
      const s = toUtc(date, hm(time)), e = s + svc.min * 60000;
      const cancel_token = crypto.randomUUID().replace(/-/g, "") + crypto.randomUUID().replace(/-/g, "");
      const { data: row, error } = await db.from("glow_bookings").insert({ service_id: svc.id, service_name: svc.name, duration_min: svc.min, price: svc.price, starts_at: new Date(s).toISOString(), ends_at: new Date(e).toISOString(),
        busy: `[${new Date(s).toISOString()},${new Date(e).toISOString()})`, name, phone, cancel_token, deposit, staff: staffId, terms_at: termsVer ? new Date().toISOString() : null, terms_ver: termsVer }).select("id").single();
      if (error) return json({ error: /overlap|exclusion|23P01/i.test(error.message + error.code) ? "taken" : "save" }, error.code === "23P01" ? 409 : 500);
      const notify: any = {}; let gcal_event_id: string | null = null;
      try {
        if (await calSource(staffId)) {
          const ev: any = await gcal(S.calendar_id, "events", { method: "POST", body: JSON.stringify({
            summary: `${name} ${phone} - ${svc.name}`,
            description: `נקבע דרך זימון התורים אונליין.\nלקוחה: ${name}\nטלפון: ${phone}\nטיפול: ${svc.name} (${svc.min} דק׳)${multi ? `\nאצל: ${P.name}` : ""}${depText}`,
            start: { dateTime: new Date(s).toISOString(), timeZone: TZ }, end: { dateTime: new Date(e).toISOString(), timeZone: TZ },
            extendedProperties: { private: { glow_booking: row.id } }, reminders: { useDefault: false, overrides: [{ method: "popup", minutes: 1440 }, { method: "popup", minutes: 30 }] }, ...(EVENT_COLOR[staffId] ? { colorId: EVENT_COLOR[staffId] } : {}) }) }, staffId);
          gcal_event_id = ev.id; notify.calendar = true;
        }
      } catch (err) {
        // Without the calendar entry the appointment is not real for Rinat — undo it and tell the client to try again.
        await db.from("glow_bookings").delete().eq("id", row.id);
        console.error("calendar insert failed", (err as Error).message);
        return json({ error: "calendar" }, 503);
      }
      const when = whenText(s);
      const withTxt = multi ? ` · אצל ${P.name}` : "";
      Object.assign(notify, await notifyRinat(S, `תור חדש: ${name} · ${svc.name} · ${when}${withTxt}`, `נקבע תור חדש דרך זימון התורים 🗓\n\n${name}\n${svc.name} (${svc.min} דק׳)${multi ? `\nאצל: ${P.name}` : ""}\n${when}\nטלפון: ${phone}${depText}${staffId === "rinat" ? "\n\nהתור כבר ביומן שלך." : ""}`, `🗓 תור חדש: ${name}${withTxt}`, `${svc.name} · ${when}${deposit ? ` · מקדמה ${deposit.amount} ₪ — לבדוק` : ""}`));
      if (staffId !== "rinat") { notify.staff = await notifyStaff(staffId, `🗓 תור חדש: ${name}`, `${svc.name} · ${when}`); await mirrorCreate(S, { id: row.id, name, phone, service_name: svc.name, duration_min: svc.min, starts_at: new Date(s).toISOString(), ends_at: new Date(e).toISOString(), staff: staffId }); }
      await db.from("glow_bookings").update({ gcal_event_id, notify }).eq("id", row.id);
      return json({ ok: true, booking: { service: svc.name, min: svc.min, start: new Date(s).toISOString(), end: new Date(e).toISOString(), when, name, token: cancel_token, wa_sent: !!notify.client_wa, deposit, with: multi ? P.name : "" } });
    }
    if (mode === "find") {
      // a client finds her own upcoming appointments by phone + name (to cancel without the link)
      if (await tooMany("find", ipHash, 10)) return json({ error: "rate" }, 429);
      await logHit("find", ipHash);
      const phone = normPhone(body.phone), name = normName(body.name).toLowerCase();
      if (!phone) return json({ error: "phone" }, 400);
      if (name.length < 2) return json({ error: "name" }, 400);
      const { data } = await db.from("glow_bookings").select("name,service_name,starts_at,cancel_token").eq("phone", phone).eq("status", "confirmed").gt("starts_at", new Date().toISOString()).order("starts_at").limit(10);
      const first = (x: string) => x.split(" ")[0];
      const mine = (data || []).filter((b: any) => { const n = String(b.name || "").toLowerCase(); return n === name || first(n) === first(name); });
      return json({ bookings: mine.map((b: any) => ({ token: b.cancel_token, service: b.service_name, when: whenText(Date.parse(b.starts_at)) })) });
    }
    if (mode === "subscribe") {
      if (await tooMany("token", ipHash, 40)) return json({ error: "rate" }, 429);
      await logHit("token", ipHash);
      const token = String(body.token || ""), sub = validSub(body.sub);
      if (!/^[a-f0-9]{64}$/.test(token) || !sub) return json({ error: "bad" }, 400);
      const { data: upd } = await db.from("glow_bookings").update({ push: sub }).eq("cancel_token", token).eq("status", "confirmed").select("id");
      if (!upd?.length) return json({ error: "not_found" }, 404);
      return json({ ok: true });
    }
    if (mode === "booking" || mode === "cancel" || mode === "confirm") {
      if (await tooMany("token", ipHash, 40)) return json({ error: "rate" }, 429);
      await logHit("token", ipHash);
      const token = String(body.token || ""); if (!/^[a-f0-9]{64}$/.test(token)) return json({ error: "not_found" }, 404);
      const { data: b } = await db.from("glow_bookings").select("id,service_id,service_name,duration_min,starts_at,ends_at,name,phone,status,gcal_event_id,gcal_mirror_id,deposit,attend_confirmed_at,staff").eq("cancel_token", token).maybeSingle();
      if (!b) return json({ error: "not_found" }, 404);
      const s = Date.parse(b.starts_at);
      const can = b.status === "confirmed" && s - Date.now() >= S.cancel_hours * 3600_000;
      const view = { service: b.service_name, min: b.duration_min, start: b.starts_at, end: b.ends_at, when: whenText(s), name: b.name, status: b.status, past: s < Date.now(), can_cancel: can, cancel_hours: S.cancel_hours,
        attend_confirmed: !!b.attend_confirmed_at, can_confirm: b.status === "confirmed" && s > Date.now() && !b.attend_confirmed_at, deposit: b.deposit ? { amount: b.deposit.amount } : null,
        ...(() => { const sv = (S.services || []).find((x: Svc) => x.id === b.service_id); return sv?.prep ? { prep: sv.prep, prep_img: sv.prep_img || "" } : {}; })() };
      if (mode === "confirm") {
        if (!view.can_confirm) return json({ ok: true, booking: view });
        await db.from("glow_bookings").update({ attend_confirmed_at: new Date().toISOString(), updated_at: new Date().toISOString() }).eq("id", b.id).eq("status", "confirmed");
        await notifyStaff(b.staff, `✅ ${b.name} אישרה הגעה`, `${b.service_name} · ${view.when}`);
        await notifyRinat(S, `אישור הגעה: ${b.name} · ${view.when}`, `${b.name} אישרה שהיא מגיעה ✅\n${b.service_name}\n${view.when}`, `✅ ${b.name} אישרה הגעה`, `${b.service_name} · ${view.when}`);
        return json({ ok: true, booking: { ...view, attend_confirmed: true, can_confirm: false } });
      }
      if (mode === "booking") return json({ booking: view, business: S.business, address: S.address, whatsapp: S.whatsapp ? "972" + S.whatsapp.slice(1) : "" });
      if (!can) return json({ error: b.status !== "confirmed" ? "already" : "late", booking: view }, 409);
      const { data: upd } = await db.from("glow_bookings").update({ status: "cancelled", cancelled_by: "client", updated_at: new Date().toISOString() }).eq("id", b.id).eq("status", "confirmed").select("id");
      if (!upd?.length) return json({ error: "already" }, 409);
      if (b.gcal_event_id) { try { await gcal(S.calendar_id, `events/${encodeURIComponent(b.gcal_event_id)}`, { method: "DELETE" }, b.staff || "rinat"); } catch (err) { console.error("calendar delete failed", (err as Error).message); } }
      await mirrorDelete(S, b);
      await notifyStaff(b.staff, `❌ ${b.name} ביטלה`, `${b.service_name} · ${view.when}`);
      await notifyRinat(S, `תור בוטל: ${b.name} · ${b.service_name} · ${view.when}`, `${b.name} ביטלה את התור שלה ❌\n\n${b.service_name}\n${view.when}\nטלפון: ${b.phone}\n\nהתור הוסר מהיומן והשעה חזרה להיות פנויה.`, `❌ ${b.name} ביטלה`, `${b.service_name} · ${view.when}`);
      return json({ ok: true, booking: { ...view, status: "cancelled", can_cancel: false } });
    }

    // ---- scheduled WhatsApp reminders ----
    if (mode === "cron_reminders") {
      const ck = req.headers.get("x-cron-key") || "";
      const { data: cs } = await db.from("os_settings").select("value").eq("key", "cron_secret").maybeSingle();
      if (!ck || !cs?.value?.k || ck !== cs.value.k) return json({ error: "forbidden" }, 403);
      const now = Date.now(), nowL = local(now), today = nowL.date;
      const synced = await syncCalendars(S);
      const mirrors = await mirrorSync(S);
      try { Object.assign(mirrors, { external: await mirrorExternal(S) }); } catch (err) { console.error("mirrorExternal", (err as Error).message); }
      const lead = S.cancel_hours + 24, cutMs = S.cancel_hours * 3600_000;
      const dayWord = (d: string) => d === today ? "היום" : d === addDays(today, 1) ? "מחר" : d === addDays(today, 2) ? "מחרתיים" : "ביום " + DAYS[weekday(d)];
      const { data: rows } = await db.from("glow_bookings").select("id,service_name,starts_at,name,phone,status,reminders,attend_confirmed_at,cancel_token,created_at,deposit,push")
        .eq("status", "confirmed").not("push", "is", null).gt("starts_at", new Date(now).toISOString()).lt("starts_at", new Date(now + (lead + 2) * 3600_000).toISOString()).limit(100);
      const sent: any[] = [];
      for (const b of rows || []) {
        if (sent.length >= 30) break;
        const st = Date.parse(b.starts_at), left = st - now, R: any = b.reminders || {}, L = local(st);
        const link = `${PAGE}?c=${b.cancel_token}`;
        let kind = "", text = "";
        // a day before the cancellation deadline, so she can still cancel free of charge; ask her to confirm
        const cut = local(st - cutMs);
        if (S.remind_24 && !R.r24 && left <= lead * 3600_000 && left > cutMs + 3600_000 && st - Date.parse(b.created_at) > (lead + 2) * 3600_000) {
          kind = "r24";
          text = `היי ${b.name} 💗\nתזכורת: ${dayWord(L.date)} בשעה ${minStr(L.min)} — ${b.service_name} ב-${S.business}.${S.address ? "\n📍 " + S.address : ""}\n\nנא לאשר הגעה בלחיצה כאן:\n${link}\n\nאם צריך לבטל, אפשר מאותו קישור עד ${dayWord(cut.date)} בשעה ${minStr(cut.min)}.${b.deposit ? " אחרי זה המקדמה לא מוחזרת." : ""}`;
        // morning of the day
        } else if (S.remind_morning && !R.morning && L.date === today && nowL.min >= S.morning_hour * 60 && L.min > nowL.min + 30 && Date.parse(b.created_at) < toUtc(today, S.morning_hour * 60) && !(R.r24 && now - Date.parse(R.r24) < 6 * 3600_000)) {
          kind = "morning";
          text = `בוקר טוב ${b.name} ☀️\nמחכות לך היום בשעה ${minStr(L.min)} — ${b.service_name}.${S.address ? "\n📍 " + S.address : ""}${b.attend_confirmed_at ? "" : "\n\nלאישור הגעה: " + link}`;
        }
        if (!kind) continue;
        const title = kind === "r24" ? `תזכורת: ${b.service_name} ${dayWord(L.date)} ב-${minStr(L.min)}` : `היום ב-${minStr(L.min)}: ${b.service_name}`;
        const short = kind === "r24" ? `${S.business} · לחצי לאישור הגעה. ביטול עד ${dayWord(cut.date)} ב-${minStr(cut.min)}${b.deposit ? ", אחר כך המקדמה לא מוחזרת" : ""}.` : `${S.business}${S.address ? " · " + S.address : ""}${b.attend_confirmed_at ? "" : " · לחצי לאישור הגעה"}`;
        const r = await pushTo(b.push, title, short, link, "glow-" + b.id);
        const ok = r === "ok";
        await db.from("glow_bookings").update({ reminders: { ...R, [kind]: ok ? new Date().toISOString() : "failed" }, ...(r === "gone" ? { push: null } : {}) }).eq("id", b.id);
        sent.push({ id: b.id, kind, ok });
      }
      // once a day, at the morning hour: tell Rinat how many WhatsApp reminders are waiting in her app
      let digest: any = null;
      if (nowL.min >= S.morning_hour * 60) {
        const tag = "digest:" + today;
        const { count: done } = await db.from("glow_book_log").select("id", { count: "exact", head: true }).eq("kind", tag);
        if (!done) {
          await db.from("glow_book_log").insert({ kind: tag });
          const { data: due } = await db.from("glow_bookings").select("starts_at,reminders").eq("status", "confirmed")
            .gte("starts_at", new Date(now).toISOString()).lt("starts_at", new Date(toUtc(addDays(today, Math.round(lead / 24) + 1), 0)).toISOString());
          const n = (due || []).filter((b: any) => { const d = local(Date.parse(b.starts_at)).date; return (d === today && !b.reminders?.morning_wa) || (d === addDays(today, 1) && !b.reminders?.r24_wa); }).length;
          if (n) digest = await notifyRinat(S, `${n} תזכורות לשלוח היום`, `יש ${n} לקוחות לשלוח להן תזכורת בווצאפ (להיום ולתורים של עוד יומיים). באפליקציה: לשונית "תורים" ← "תזכורות לשלוח".`, `📲 ${n} תזכורות לשלוח`, "לחצי כדי לשלוח מהווצאפ שלך בלחיצה לכל לקוחה");
        }
      }
      // every evening at 20:00: each of them gets tomorrow's appointments (only when she has any)
      let evening: any = null;
      if (nowL.min >= 20 * 60) {
        const tomorrow = addDays(today, 1), tag = "eve:" + today;
        const { count: done } = await db.from("glow_book_log").select("id", { count: "exact", head: true }).eq("kind", tag);
        if (!done) {
          await db.from("glow_book_log").insert({ kind: tag });
          const { data: tb } = await db.from("glow_bookings").select("starts_at,name,service_name,staff").eq("status", "confirmed")
            .gte("starts_at", new Date(toUtc(tomorrow, 0)).toISOString()).lt("starts_at", new Date(toUtc(addDays(tomorrow, 1), 0)).toISOString()).order("starts_at");
          const people = await loadPeople(S); evening = {};
          const lines = (list: any[]) => list.map((b) => `${minStr(local(Date.parse(b.starts_at)).min)} ${b.name} · ${b.service_name}`).join("\n");
          for (const P of people) {
            const mine = (tb || []).filter((b: any) => (b.staff || "rinat") === P.id);
            const others = P.id === "rinat" ? (tb || []).filter((b: any) => (b.staff || "rinat") !== "rinat") : [];
            if (!mine.length && !others.length) continue;
            const title = mine.length ? `🗓 מחר: ${mine.length === 1 ? "תור אחד" : mine.length + " תורים"}` : "🗓 מחר בקליניקה";
            const first = mine[0] ? `ראשון ב-${minStr(local(Date.parse(mine[0].starts_at)).min)}: ${mine[0].name} · ${mine[0].service_name}` : "";
            const otherTxt = others.length ? people.filter((x) => x.id !== "rinat").map((x) => { const n = others.filter((b: any) => b.staff === x.id).length; return n ? `${x.name}: ${n}` : ""; }).filter(Boolean).join(", ") : "";
            const short = [first, mine.length > 1 ? `ועוד ${mine.length - 1}` : "", otherTxt ? `(${otherTxt})` : ""].filter(Boolean).join(" · ");
            if (P.id === "rinat") evening.rinat = await notifyRinat(S, `${title} · ${tomorrow}`, `${lines(mine) || "אין לך תורים מחר."}${others.length ? `\n\nתורים של הצוות:\n${lines(others)}` : ""}`, title, short);
            else evening[P.id] = await notifyStaff(P.id, title, short);
          }
        }
      }
      return json({ ok: true, synced, mirrors, sent, digest, evening });
    }

    // ---- WhatsApp bot ----
    if (mode.startsWith("bot_")) {
      const k = req.headers.get("x-bot-key") || "";
      if (k.length < 32 || !botHash || (await tooMany("bot_fail", ipHash, 20))) return json({ error: "forbidden" }, 403);
      if ((await sha(k)) !== botHash) { await logHit("bot_fail", ipHash); return json({ error: "forbidden" }, 403); }
      const cols = "id,service_id,service_name,duration_min,price,starts_at,ends_at,name,phone,status,cancelled_by,deposit,gcal_event_id,created_at,updated_at,staff";
      if (mode === "bot_feed") {
        let q = db.from("glow_bookings").select(cols).order("starts_at").limit(500);
        if (isDate(body.date)) q = q.gte("starts_at", new Date(toUtc(body.date, 0)).toISOString()).lt("starts_at", new Date(toUtc(addDays(body.date, 1), 0)).toISOString());
        else if (body.since && !Number.isNaN(Date.parse(body.since))) q = q.gte("updated_at", new Date(Date.parse(body.since)).toISOString());
        else q = q.gte("updated_at", new Date(Date.now() - 86400_000).toISOString());
        const { data } = await q;
        return json({ now: new Date().toISOString(), bookings: (data || []).map((b: any) => ({ ...b, when: whenText(Date.parse(b.starts_at)), date: local(Date.parse(b.starts_at)).date, time: minStr(local(Date.parse(b.starts_at)).min) })) });
      }
      if (mode === "bot_deposit") {
        const id = String(body.id || ""), st = String(body.status || "");
        if (!/^[0-9a-f-]{36}$/.test(id) || !["received", "missing"].includes(st)) return json({ error: "bad" }, 400);
        const { data: b } = await db.from("glow_bookings").select("deposit").eq("id", id).maybeSingle();
        if (!b?.deposit) return json({ error: "not_found" }, 404);
        await db.from("glow_bookings").update({ deposit: { ...b.deposit, status: st, checked_at: new Date().toISOString(), checked_by: "bot", ref: cleanText(body.ref, 80) || undefined }, updated_at: new Date().toISOString() }).eq("id", id);
        return json({ ok: true });
      }
      return json({ error: "unknown mode" }, 400);
    }

    // ---- an employee's own app ----
    if (mode.startsWith("staff_")) {
      const me = await staffFrom(req, ipHash);
      if (!me) return json({ error: "forbidden" }, 403);
      const slot = slotOf(me.id);
      if (mode === "staff_get") {
        const g: any = await vget(slot); let calendar: any = { ok: false, connected: !!(g?.refresh_token && !g?.broken) };
        if (calendar.connected) { try { await calendarBusy("", Date.now(), Date.now() + 86400_000, me.id); calendar = { ok: true, connected: true, email: g.email || "", all: String(g.scope || "").includes("calendarlist") }; } catch (e) { calendar = { ok: false, connected: true, email: g.email || "", reason: String((e as Error).message || e).slice(0, 120) }; } }
        const people = await loadPeople(S);
        const { data: rows } = await db.from("glow_bookings").select("id,service_name,duration_min,starts_at,ends_at,name,phone,status,staff,attend_confirmed_at,cancel_token").eq("status", "confirmed").gte("starts_at", new Date(Date.now() - 14 * 86400_000).toISOString()).order("starts_at").limit(500);
        let vapid = ""; try { vapid = await pushInit(); } catch (_) { /* no push */ }
        // she sees everyone's appointments in the shared calendar; client phone numbers only on her own
        const gb = await calBusyList(S, me.id);
        return json({ me: { id: me.id, name: me.name, value: sanitizeAvail(me.value || {}, {}) }, calendar, vapid, gbusy: { [me.id]: gb.busy }, push_count: Array.isArray(me.push) ? me.push.length : 0, business: S.business,
          staff: people.map((p) => ({ id: p.id, name: p.name, hours: p.hours, dates: p.dates || {}, dates_only: !!p.dates_only, open_until: p.open_until || "", weekly: p.weekly || [], blocks: (p.blocks || []).map((b: any) => ({ ...b, note: p.id === me.id ? b.note : "" })) })), services: (S.services || []).filter((x: Svc) => (x.staff || ["rinat"]).includes(me.id) || (x.staff_extra || []).some((y) => y.id === me.id)).map((x: Svc) => ({ id: x.id, name: x.name, min: x.min })),
          address: S.address || "", bookings: (rows || []).map((b: any) => { const { cancel_token, ...x } = b; return { ...x, phone: b.staff === me.id ? b.phone : "", link: b.staff === me.id && cancel_token ? `${PAGE}?c=${cancel_token}` : "" }; }) });
      }
      if (mode === "staff_add") {
        const r: any = await addManual(S, body, me.id, me.id);
        return json(r, r.status || 200);
      }
      if (mode === "staff_move") {
        const r: any = await moveBooking(S, String(body.id || ""), String(body.start || ""), body.force === true, me.id, me.id);
        return json(r, r.status || 200);
      }
      if (mode === "staff_save") {
        const value = sanitizeAvail(body.value || {}, me.value || {});
        await db.from("glow_staff").update({ value, updated_at: new Date().toISOString() }).eq("id", me.id);
        return json({ ok: true, value });
      }
      if (mode === "staff_google_url") {
        if (!CID || !CSECRET) return json({ error: "no_client" }, 400);
        const st = crypto.randomUUID().replace(/-/g, "");
        await db.from("os_vault").upsert({ key: "google_state", value: { s: st, exp: Date.now() + 15 * 60e3, slot }, updated_at: new Date().toISOString() });
        const u = new URL("https://accounts.google.com/o/oauth2/v2/auth");
        Object.entries({ client_id: CID, redirect_uri: `${SB_URL}/functions/v1/os-google`, response_type: "code", scope: "openid email https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/calendar.calendarlist.readonly", access_type: "offline", prompt: "consent select_account", state: st }).forEach(([k, v]) => u.searchParams.set(k, v));
        return json({ url: u.toString() });
      }
      if (mode === "staff_google_disconnect") {
        await db.from("os_vault").upsert({ key: slot, value: {}, updated_at: new Date().toISOString() });
        return json({ ok: true });
      }
      if (mode === "staff_push") {
        const sub = validSub(body.sub); if (!sub) return json({ error: "bad" }, 400);
        const list = (Array.isArray(me.push) ? me.push : []).filter((x: any) => x.endpoint !== sub.endpoint); list.push(sub);
        await db.from("glow_staff").update({ push: list.slice(-5) }).eq("id", me.id);
        const r = await pushTo(sub, "Glow · " + me.name, "ההתראות פעילות ✓ כאן יופיעו התורים החדשים שלך.", "/staff.html", "glow-staff");
        return json({ ok: r === "ok" });
      }
      return json({ error: "unknown mode" }, 400);
    }

    // ---- admin ----
    if (!mode.startsWith("admin_")) return json({ error: "unknown mode" }, 400);
    if (!admin) return json({ error: "forbidden" }, 403);
    if (mode === "admin_google_url") {
      if (!CID || !CSECRET) return json({ error: "no_client" }, 400);
      const s = crypto.randomUUID().replace(/-/g, "");
      await db.from("os_vault").upsert({ key: "google_state", value: { s, exp: Date.now() + 15 * 60e3, slot: "google_glowcal" }, updated_at: new Date().toISOString() });
      const u = new URL("https://accounts.google.com/o/oauth2/v2/auth");
      Object.entries({ client_id: CID, redirect_uri: `${SB_URL}/functions/v1/os-google`, response_type: "code", scope: "openid email https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/calendar.calendarlist.readonly", access_type: "offline", prompt: "consent", state: s, login_hint: S.calendar_id || "" }).forEach(([k, v]) => v && u.searchParams.set(k, v));
      return json({ url: u.toString() });
    }
    if (mode === "admin_reminded") {
      const id = String(body.id || ""), kind = String(body.kind || "");
      if (!/^[0-9a-f-]{36}$/.test(id) || !["r24", "morning"].includes(kind)) return json({ error: "bad" }, 400);
      const { data: b } = await db.from("glow_bookings").select("reminders").eq("id", id).maybeSingle();
      if (!b) return json({ error: "not_found" }, 404);
      await db.from("glow_bookings").update({ reminders: { ...(b.reminders || {}), [kind + "_wa"]: new Date().toISOString() } }).eq("id", id);
      return json({ ok: true });
    }
    if (mode === "admin_push") {
      const sub = validSub(body.sub); if (!sub) return json({ error: "bad" }, 400);
      const { data } = await db.from("glow_book_settings").select("admin_push").eq("id", "main").maybeSingle();
      const list = (Array.isArray(data?.admin_push) ? data!.admin_push : []).filter((x: any) => x.endpoint !== sub.endpoint);
      list.push(sub);
      await db.from("glow_book_settings").update({ admin_push: list.slice(-5) }).eq("id", "main");
      const r = await pushTo(sub, "Glow ניהול", "ההתראות פעילות ✓ כאן יופיעו תורים חדשים, ביטולים ואישורי הגעה.", "/admin.html", "glow-admin");
      return json({ ok: r === "ok" });
    }
    if (mode === "admin_google_disconnect") {
      await db.from("os_vault").upsert({ key: "google_glowcal", value: {}, updated_at: new Date().toISOString() });
      return json({ ok: true });
    }
    if (mode === "admin_get" || mode === "admin_test") {
      let calendar: any = { ok: false };
      const src = (await calSource())!; const gv: any = src.own ? await vget("google_glowcal") : null;
      try { const c = await calendarBusy(S.calendar_id, Date.now(), Date.now() + 86400_000); calendar = { ok: true, write: ["owner", "writer"].includes(c.role), role: c.role, own: src.own, email: gv?.email || "", all: String(gv?.scope || "").includes("calendarlist") }; }
      catch (e) { const st = (e as any).status; calendar = { ok: false, reason: st === 404 ? "not_shared" : String((e as Error).message || e).slice(0, 120) }; }
      const { data: upcoming } = await db.from("glow_bookings").select("id,service_name,duration_min,starts_at,ends_at,name,phone,status,cancelled_by,created_at,deposit,attend_confirmed_at,reminders,cancel_token,staff").gte("starts_at", new Date(Date.now() - 14 * 86400_000).toISOString()).order("starts_at").limit(500);
      const { data: srows } = await db.from("glow_staff").select("id,name,active,value,token_hash,push").order("id");
      const staff = [];
      for (const r of srows || []) { const g: any = await vget(slotOf(r.id)); staff.push({ id: r.id, name: r.name, active: r.active, value: sanitizeAvail(r.value || {}, {}), has_link: !!r.token_hash, push_count: Array.isArray(r.push) ? r.push.length : 0, calendar: g?.refresh_token && !g?.broken ? (g.email || "מחובר") : "" }); }
      const kg: any = await vget("google");
      let vapid = ""; try { vapid = await pushInit(); } catch (_) { /* no push */ }
      const { data: ap } = await db.from("glow_book_settings").select("admin_push").eq("id", "main").maybeSingle();
      const gbusy: Record<string, any[]> = { rinat: (await calBusyList(S, "rinat")).busy };
      for (const x of staff) if (x.calendar) gbusy[x.id] = (await calBusyList(S, x.id)).busy;
      return json({ value: S, staff, gbusy, calendar, share_with: kg?.email || "", vapid, admin_push_count: Array.isArray(ap?.admin_push) ? ap!.admin_push.length : 0, page: PAGE, bookings: (upcoming || []).map((b: any) => ({ ...b, when: whenText(Date.parse(b.starts_at)) })) });
    }
    if (mode === "admin_cal_check") {
      // diagnostics for "my calendar event doesn't block": every event of one date in that person's calendar, with
      // whether it counts as busy (no titles)
      const who = String(body.who || "rinat"), date = String(body.date || "");
      if (!STAFF_IDS.test(who) || !isDate(date)) return json({ error: "bad" }, 400);
      const src = await calSource(who); if (!src) return json({ connected: false });
      if (body.all) {
        // every calendar in her list (any access level): its role and that date's events (times, busy/free; no titles)
        const t = await accessToken(src.slot);
        const cl: any = await (await fetch("https://www.googleapis.com/calendar/v3/users/me/calendarList?fields=items(id,primary,selected,hidden,accessRole)", { headers: { Authorization: `Bearer ${t}` } })).json();
        const out: any[] = [];
        for (const c of cl.items || []) {
          const q = new URLSearchParams({ singleEvents: "true", timeMin: new Date(toUtc(date, 0)).toISOString(), timeMax: new Date(toUtc(addDays(date, 1), 0)).toISOString(), maxResults: "50", fields: "items(status,transparency,start,end)" });
          const r = await fetch(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(c.id)}/events?${q}`, { headers: { Authorization: `Bearer ${t}` } });
          const j: any = await r.json().catch(() => ({}));
          out.push({ n: out.length, primary: !!c.primary, role: c.accessRole, selected: c.selected !== false, hidden: !!c.hidden, kind: /holiday|contacts|birthday/i.test(c.id) ? "system" : /group\.calendar/.test(c.id) ? "secondary" : "account", status: r.status, events: (j.items || []).map((e: any) => ({ s: e.start?.dateTime || e.start?.date, e: e.end?.dateTime || e.end?.date, busy: e.transparency !== "transparent" })) });
        }
        return json({ calendars: out });
      }
      const q = new URLSearchParams({ singleEvents: "true", orderBy: "startTime", timeMin: new Date(toUtc(date, 0)).toISOString(), timeMax: new Date(toUtc(addDays(date, 1), 0)).toISOString(), maxResults: "100", fields: "accessRole,summary,timeZone,items(status,transparency,start,end,eventType,colorId,extendedProperties)" });
      const c: any = await gcal(S.calendar_id, `events?${q}`, {}, who);
      return json({ connected: true, own: src.own, calendars: (await ownCalendars(who)).length, busy_that_day: (await calendarBusy(S.calendar_id, toUtc(date, 0), toUtc(addDays(date, 1), 0), who)).busy.length, calendar: c.summary || "", tz: c.timeZone, role: c.accessRole, events: (c.items || []).map((e: any) => ({ start: e.start, end: e.end, status: e.status, busy: e.transparency !== "transparent", type: e.eventType, color: e.colorId || "", copy_of: e.extendedProperties?.private?.glow_mirror || "", booking: e.extendedProperties?.private?.glow_booking || "" })) });
    }
    if (mode === "admin_staff_save") {
      const id = String(body.id || ""); if (!STAFF_IDS.test(id) || id === "rinat") return json({ error: "bad" }, 400);
      const { data: cur } = await db.from("glow_staff").select("value").eq("id", id).maybeSingle(); if (!cur) return json({ error: "not_found" }, 404);
      const value = sanitizeAvail(body.value || {}, cur.value || {});
      const patch: any = { value, updated_at: new Date().toISOString() };
      if (typeof body.name === "string" && cleanText(body.name, 30)) patch.name = cleanText(body.name, 30);
      if (typeof body.active === "boolean") patch.active = body.active;
      await db.from("glow_staff").update(patch).eq("id", id);
      return json({ ok: true, value });
    }
    if (mode === "admin_staff_link") {
      // a new secret link for an employee; the previous one stops working
      const id = String(body.id || ""); if (!STAFF_IDS.test(id) || id === "rinat") return json({ error: "bad" }, 400);
      const t = [...crypto.getRandomValues(new Uint8Array(24))].map((x) => x.toString(16).padStart(2, "0")).join("");
      const { data: upd } = await db.from("glow_staff").update({ token_hash: await sha(t), updated_at: new Date().toISOString() }).eq("id", id).select("id");
      if (!upd?.length) return json({ error: "not_found" }, 404);
      return json({ ok: true, link: `${PAGE}staff.html#k=${t}` });
    }
    if (mode === "admin_save") {
      const { data: ids } = await db.from("glow_staff").select("id");
      const value = sanitizeSettings(body.value, S, ["rinat", ...(ids || []).map((r: any) => r.id)]);
      const { error } = await db.from("glow_book_settings").update({ value, updated_at: new Date().toISOString() }).eq("id", "main");
      if (error) return json({ error: "save" }, 500);
      return json({ ok: true, value });
    }
    if (mode === "admin_deposit") {
      const id = String(body.id || ""), st = String(body.status || "");
      if (!/^[0-9a-f-]{36}$/.test(id) || !["received", "missing", "claimed"].includes(st)) return json({ error: "bad" }, 400);
      const { data: b } = await db.from("glow_bookings").select("deposit").eq("id", id).maybeSingle();
      if (!b?.deposit) return json({ error: "not_found" }, 404);
      await db.from("glow_bookings").update({ deposit: { ...b.deposit, status: st, checked_at: new Date().toISOString() }, updated_at: new Date().toISOString() }).eq("id", id);
      return json({ ok: true });
    }
    if (mode === "admin_announce") {
      // a one-off app notification to Rinat and/or the team (e.g. "a new feature was added") — push only, no email
      const t = (x: any) => ({ title: cleanText(x?.title, 60), body: cleanText(x?.body, 200) });
      const out: any = {};
      if (body.rinat?.title) {
        const m = t(body.rinat); const { data } = await db.from("glow_book_settings").select("admin_push").eq("id", "main").maybeSingle();
        out.rinat = 0; for (const sub of (Array.isArray(data?.admin_push) ? data!.admin_push : [])) if (await pushTo(sub, m.title, m.body, "/admin.html", "glow-news") === "ok") out.rinat++;
      }
      if (body.staff?.title) {
        const m = t(body.staff); const { data } = await db.from("glow_staff").select("id,push").eq("active", true);
        for (const r of data || []) { out[r.id] = 0; for (const sub of (Array.isArray(r.push) ? r.push : [])) if (await pushTo(sub, m.title, m.body, "/staff.html", "glow-news") === "ok") out[r.id]++; }
      }
      return json({ ok: true, sent: out });
    }
    if (mode === "admin_add") {
      const r: any = await addManual(S, body, "rinat");
      return json(r, r.status || 200);
    }
    if (mode === "admin_reassign") {
      const r: any = await reassignBooking(S, String(body.id || ""), String(body.to || ""), body.force === true);
      return json(r, r.status || 200);
    }
    // bring back an appointment that was cancelled by mistake (its time, client and link stay the same). Her calendar event
    // is restored if Google still has it, otherwise made again; the copy in Rinat's calendar follows. Nobody is notified.
    if (mode === "admin_restore") {
      const id = String(body.id || ""); if (!/^[0-9a-f-]{36}$/.test(id)) return json({ error: "bad" }, 400);
      const { data: b } = await db.from("glow_bookings").select("id,name,phone,service_id,service_name,duration_min,starts_at,ends_at,staff,gcal_event_id,status").eq("id", id).maybeSingle();
      if (!b || b.status !== "cancelled") return json({ error: "not_found" }, 404);
      const s = Date.parse(b.starts_at), e = Date.parse(b.ends_at);
      if (e < Date.now()) return json({ error: "past" }, 400);
      const lc = await laserClash(S, { id: b.service_id, name: b.service_name }, s, e, b.id, b.gcal_event_id || ""); if (lc) return json(lc, 409);
      const { error } = await db.from("glow_bookings").update({ status: "confirmed", cancelled_by: null, gcal_mirror_id: null, reminders: {}, updated_at: new Date().toISOString() }).eq("id", id).eq("status", "cancelled");
      if (error) return json({ error: String(error.code) === "23P01" ? "taken" : "server" }, 409);
      let calendar = "", before: any = null;
      if (await calSource(b.staff)) {
        const times = { start: { dateTime: new Date(s).toISOString(), timeZone: TZ }, end: { dateTime: new Date(e).toISOString(), timeZone: TZ } };
        if (b.gcal_event_id) {
          try { const old: any = await gcal(S.calendar_id, `events/${encodeURIComponent(b.gcal_event_id)}?fields=status,updated,start`, {}, b.staff); before = old; } catch (_) { /* gone for good */ }
          if (before) { try { await gcal(S.calendar_id, `events/${encodeURIComponent(b.gcal_event_id)}`, { method: "PATCH", body: JSON.stringify({ status: "confirmed", ...times }) }, b.staff); calendar = "restored"; } catch (_) { /* make a new one */ } }
        }
        if (!calendar) {
          try {
            const ev: any = await gcal(S.calendar_id, "events", { method: "POST", body: JSON.stringify({ summary: `${b.name} ${b.phone} - ${b.service_name}`,
              description: `לקוחה: ${b.name}\nטלפון: ${b.phone}\nטיפול: ${b.service_name} (${b.duration_min} דק׳)`, ...times,
              extendedProperties: { private: { glow_booking: id } }, reminders: { useDefault: false, overrides: [{ method: "popup", minutes: 1440 }, { method: "popup", minutes: 30 }] }, ...(EVENT_COLOR[b.staff] ? { colorId: EVENT_COLOR[b.staff] } : {}) }) }, b.staff);
            await db.from("glow_bookings").update({ gcal_event_id: ev.id }).eq("id", id); calendar = "new";
          } catch (err) { calendar = "failed: " + (err as Error).message.slice(0, 80); }
        }
      }
      if ((b.staff || "rinat") !== "rinat") { const { data: nb } = await db.from("glow_bookings").select("id,name,phone,service_name,duration_min,starts_at,ends_at,staff,gcal_mirror_id").eq("id", id).maybeSingle(); await mirrorCreate(S, nb); }
      const { data: fin } = await db.from("glow_bookings").select("gcal_event_id,gcal_mirror_id").eq("id", id).maybeSingle();
      await db.from("glow_book_log").insert({ kind: "restore:" + id });
      return json({ ok: true, calendar, before, mirror: !!fin?.gcal_mirror_id, when: whenText(s) });
    }
    if (mode === "admin_move") {
      const r: any = await moveBooking(S, String(body.id || ""), String(body.start || ""), body.force === true, "rinat");
      return json(r, r.status || 200);
    }
    if (mode === "admin_cancel") {
      if (!/^[0-9a-f-]{36}$/.test(String(body.id || ""))) return json({ error: "not_found" }, 404);
      const { data: cur } = await db.from("glow_bookings").select("starts_at,deposit,staff,name,service_name").eq("id", String(body.id)).maybeSingle();
      const late = !!cur && Date.parse(cur.starts_at) - Date.now() < S.cancel_hours * 3600_000;
      const dep = cur?.deposit ? { ...cur.deposit, kept: late } : null;
      const { data: b } = await db.from("glow_bookings").update({ status: "cancelled", cancelled_by: "rinat", deposit: dep, updated_at: new Date().toISOString() }).eq("id", String(body.id || "")).eq("status", "confirmed").select("gcal_event_id,gcal_mirror_id").maybeSingle();
      if (!b) return json({ error: "not_found" }, 404);
      if (b.gcal_event_id) { try { await gcal(S.calendar_id, `events/${encodeURIComponent(b.gcal_event_id)}`, { method: "DELETE" }, cur?.staff || "rinat"); } catch (_) { /* already gone */ } }
      await mirrorDelete(S, { id: String(body.id), gcal_mirror_id: (b as any).gcal_mirror_id });
      if (cur?.staff && cur.staff !== "rinat") await notifyStaff(cur.staff, `❌ תור בוטל: ${cur.name}`, `${cur.service_name} · ${whenText(Date.parse(cur.starts_at))}`);
      return json({ ok: true });
    }
    return json({ error: "unknown mode" }, 400);
  } catch (e) {
    console.error(mode, (e as Error).message);
    return json({ error: "server" }, 500);
  }
});
