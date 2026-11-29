// Karin OS — phone calls from the iPhone into "שיחות ותמלולים".
// Flow: Karin records a call on the iPhone (Phone → More → Call Recording), then shares the recording from Notes
// to the "שלח ל-Karin OS" Shortcut, which POSTs the audio here with her upload key.
// Here: save the audio to a private bucket, transcribe in Hebrew with speakers (ElevenLabs Scribe, her existing key),
// summarise + classify with Claude Haiku, and store the call as an os_items row (kind "calls") with tasks for Karin.
// Nothing is sent to anyone. Secrets: ELEVEN_KEY, ANTHROPIC_API_KEY (function secrets). Upload key: os_settings "calls_upload"
// (a SHA-256 hash only; the key itself is shown to Karin once in the app).
// @ts-nocheck
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const ELEVEN = Deno.env.get("ELEVEN_KEY") || "";
const ANTH = Deno.env.get("ANTHROPIC_API_KEY") || "";
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-upload-key, x-name, x-filename", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const json = (o: unknown, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" } });
const now = () => new Date().toISOString();
const MAX = 60 * 1024 * 1024;   // ~1 hour of AAC

async function sha(s: string) { const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)); return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, "0")).join(""); }
function aalOk(token: string, user: any) {
  if (!(user?.factors || []).some((f: any) => f.status === "verified")) return true;
  try { let b = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"); b += "=".repeat((4 - b.length % 4) % 4); return JSON.parse(atob(b)).aal === "aal2"; } catch { return false; }
}
async function isKarin(req: Request) {
  const token = (req.headers.get("Authorization") || "").replace("Bearer ", ""); if (!token) return false;
  const { data: u } = await db.auth.getUser(token); const email = u?.user?.email?.toLowerCase(); if (!email) return false;
  const { data: fm } = await db.from("family_members").select("owner_id,role").eq("email", email).maybeSingle();
  return !!fm && fm.owner_id === "karin" && fm.role === "admin" && aalOk(token, u?.user);
}
const hhmm = (s: number) => `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

async function transcribe(bytes: Uint8Array, name: string) {
  const fd = new FormData();
  fd.append("model_id", "scribe_v2"); fd.append("language_code", "heb"); fd.append("diarize", "true"); fd.append("num_speakers", "2"); fd.append("tag_audio_events", "false");
  fd.append("file", new Blob([bytes]), name || "call.m4a");
  const r = await fetch("https://api.elevenlabs.io/v1/speech-to-text", { method: "POST", headers: { "xi-api-key": ELEVEN }, body: fd });
  const j = await r.json(); if (!r.ok) throw new Error("transcribe: " + JSON.stringify(j).slice(0, 300));
  // group words into speaker turns
  const segs: any[] = []; let cur: any = null;
  for (const w of (j.words || [])) {
    if (w.type === "audio_event") continue;
    const sp = w.speaker_id || "speaker_0";
    if (!cur || cur.sp !== sp) { cur = { sp, t: w.start || 0, text: "" }; segs.push(cur); }
    cur.text += w.text;
  }
  segs.forEach((s) => s.text = s.text.trim());
  const dur = Math.round((j.words || []).reduce((m: number, w: any) => Math.max(m, w.end || 0), 0));
  return { segs: segs.filter((s) => s.text), text: j.text || "", dur };
}

async function analyse(segs: any[], hint: string) {
  const lines = segs.map((s) => `[${hhmm(s.t)}] ${s.sp}: ${s.text}`).join("\n").slice(0, 60000);
  const prompt = `את/ה העוזר/ת של קרין עטר. לפניך תמלול של שיחת טלפון שקרין הקליטה באייפון. הדוברים מסומנים speaker_0/speaker_1.
${hint ? `קרין רשמה שהשיחה עם: ${hint}.\n` : ""}העסקים של קרין: Goldchain AI (העסק שלה: סוכני AI ואוטומציות לעסקים), Glow House (הקליניקה של רינת), בן-חור (מפעל עמודי תאורה), 4X, ואישי.
החזר JSON בלבד בעברית:
{"speakers":{"speaker_0":"קרין או שם הדובר/ת","speaker_1":"..."},"contact_name":"שם הצד השני אם נאמר, אחרת \"\"","tag":"אחד מ: ליד AI, ליד, לקוח, ספק, איש קשר, אישי, לא מזוהה","biz":"אחד מ: Goldchain AI, Glow House, בן-חור, 4X, אישי","title":"כותרת קצרה לשיחה (עד 6 מילים)","one_line":"שורה אחת: על מה השיחה","summary":"3-5 משפטים: מה נאמר ולמה זה חשוב","decisions":["..."],"actions":[{"task":"...","owner":"קרין/הצד השני","due":"YYYY-MM-DD אם נאמר מועד, אחרת \"\""}],"facts":["עובדות יציבות על הצד השני ששווה לזכור"],"followup":"הצעד הבא במשפט אחד"}
אם אי אפשר לדעת מי קרין, הנח שהדוברת שמדברת בגוף ראשון על העסקים שלה היא קרין. התאריך היום: ${now().slice(0, 10)}.
התמלול:
"""${lines}"""`;
  const r = await fetch("https://api.anthropic.com/v1/messages", { method: "POST", headers: { "x-api-key": ANTH, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model: "claude-haiku-5-5", max_tokens: 1500, messages: [{ role: "user", content: prompt }] }) });
  const j = await r.json(); if (!r.ok) throw new Error("analyse: " + JSON.stringify(j).slice(0, 300));
  const t = (j.content || []).map((c: any) => c.text || "").join(""); const m = t.match(/\{[\s\S]*\}/);
  return JSON.parse(m ? m[0] : t);
}

async function process(id: string, path: string, name: string, hint: string, at: string) {
  const upd = async (data: any) => { const { data: row } = await db.from("os_items").select("data").eq("id", id).single(); await db.from("os_items").update({ data: { ...(row?.data || {}), ...data }, updated_at: now() }).eq("id", id); };
  try {
    const { data: file, error } = await db.storage.from("calls").download(path); if (error) throw error;
    const tr = await transcribe(new Uint8Array(await file.arrayBuffer()), name);
    let a: any = {}; try { a = await analyse(tr.segs, hint); } catch (e) { a = { summary: "", one_line: "התמלול נשמר; הסיכום נכשל", error: String(e).slice(0, 200) }; }
    const sp = a.speakers || {};
    const segments = tr.segs.map((s) => ({ t: s.t, who: sp[s.sp] || s.sp, text: s.text }));
    const d = new Date(at);
    await upd({ status: "done", contactName: a.contact_name || hint || "", tag: a.tag || "לא מזוהה", biz: a.biz || "", title: a.title || "", oneLine: a.one_line || "", summary: a.summary || "",
      decisions: a.decisions || [], actions: a.actions || [], facts: a.facts || [], followup: a.followup || "", duration: tr.dur, segments,
      transcript: segments.map((s) => `${s.who}: ${s.text}`).join("\n"), date: d.toLocaleDateString("sv-SE", { timeZone: "Asia/Jerusalem" }), time: d.toLocaleTimeString("he-IL", { timeZone: "Asia/Jerusalem", hour: "2-digit", minute: "2-digit" }) });
    for (const x of (a.actions || [])) if (!x.owner || /קרין/.test(x.owner))
      await db.from("os_tasks").insert({ title: `${x.task || x} — ${a.contact_name || hint || "שיחה"}`, due: /^\d{4}-\d\d-\d\d$/.test(x.due || "") ? x.due : null, agent: "pa", status: "open", source: "שיחה" });
  } catch (e) { console.error(e); await upd({ status: "error", error: String((e as Error).message || e).slice(0, 300) }); }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const url = new URL(req.url);

  // ---- upload from the iPhone Shortcut ----
  if (url.searchParams.get("up") === "1") {
    const key = req.headers.get("x-upload-key") || "";
    const { data: s } = await db.from("os_settings").select("value").eq("key", "calls_upload").maybeSingle();
    if (!key || !s?.value?.hash || (await sha(key)) !== s.value.hash) return json({ error: "forbidden" }, 403);
    const buf = new Uint8Array(await req.arrayBuffer());
    if (buf.length < 2000) return json({ error: "empty" }, 400);
    if (buf.length > MAX) return json({ error: "too_big" }, 413);
    const name = decodeURIComponent(req.headers.get("x-filename") || "call.m4a").slice(0, 120);
    const hint = decodeURIComponent(req.headers.get("x-name") || "").slice(0, 80);
    const at = now(); const ext = (name.split(".").pop() || "m4a").replace(/[^a-z0-9]/gi, "").slice(0, 5) || "m4a";
    const path = `${at.slice(0, 10)}/${crypto.randomUUID()}.${ext}`;
    const { error: ue } = await db.storage.from("calls").upload(path, buf, { contentType: req.headers.get("content-type") || "audio/mp4" });
    if (ue) return json({ error: "store_failed" }, 500);
    const { data: row, error: ie } = await db.from("os_items").insert({ kind: "calls", data: { kind: "שיחת טלפון", source: "iphone", status: "processing", audio: path, contactName: hint, date: at.slice(0, 10), at } }).select("id").single();
    if (ie) return json({ error: "save_failed" }, 500);
    EdgeRuntime.waitUntil(process(row.id, path, name, hint, at));
    return json({ ok: true, message: "השיחה התקבלה ✓ התמלול והסיכום יופיעו ב-Karin OS בעוד כדקה" });
  }

  if (!(await isKarin(req))) return json({ error: "forbidden" }, 403);
  const body = await req.json().catch(() => ({}));
  if (body.mode === "new_key") {   // Karin creates (or replaces) the upload key; only its hash is stored
    const key = "kc_" + crypto.randomUUID().replace(/-/g, "") + crypto.randomUUID().replace(/-/g, "").slice(0, 16);
    await db.from("os_settings").upsert({ key: "calls_upload", value: { hash: await sha(key), created: now() }, updated_at: now() });
    return json({ key, url: `${Deno.env.get("SUPABASE_URL")}/functions/v1/os-calls?up=1` });
  }
  if (body.mode === "audio" && body.path) {   // short-lived link to listen to a recording
    const { data, error } = await db.storage.from("calls").createSignedUrl(String(body.path), 600);
    return error ? json({ error: "not_found" }, 404) : json({ url: data.signedUrl });
  }
  if (body.mode === "retry" && body.id) {
    const { data: row } = await db.from("os_items").select("data").eq("id", body.id).single();
    if (!row?.data?.audio) return json({ error: "no_audio" }, 400);
    EdgeRuntime.waitUntil(process(body.id, row.data.audio, row.data.audio, row.data.contactName || "", row.data.at || now()));
    return json({ ok: true });
  }
  return json({ error: "unknown mode" }, 400);
});
