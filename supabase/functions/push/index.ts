// Ons Twee – Supabase Edge Function that sends push notifications.
//   { "type": "reminders" }                     every 5 min: events starting within the hour (incl. recurring)
//   { "type": "digest" }                        07:00 daily: chores, birthdays, trips, today's events, expiring documents
//   { "type": "budget", "transaction_id": ... } after an expense: alert if a category just went over budget
//   { "type": "added", "table", "id", "by" }    after an insert: tell the OTHER partner what was added
// Keys + shared secret are read from the database (private.config via public.push_config(), service role only).
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are provided automatically by Supabase.

import webpush from "npm:web-push@3.6.7";
import { createClient } from "npm:@supabase/supabase-js@2.117.3";

function serviceKey() {
  const legacy = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (legacy) return legacy;
  try { const keys = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}"); return keys.default ?? Object.values(keys)[0]; } catch { return ""; }
}
const db = createClient(Deno.env.get("SUPABASE_URL")!, serviceKey() as string, { auth: { persistSession: false } });
let CFG: Record<string, string> | null = null;
async function config() {
  if (CFG) return CFG;
  const { data, error } = await db.rpc("push_config");
  if (error) throw error;
  CFG = Object.fromEntries((data ?? []).map((r: { key: string; value: string }) => [r.key, r.value]));
  webpush.setVapidDetails(CFG.vapid_subject || "mailto:us@example.com", CFG.vapid_public, CFG.vapid_private);
  return CFG;
}

const CATS: Record<string, string> = {
  groceries: "🛒 Groceries", eating_out: "🍔 Eating out", home: "🏠 Home & rent", utilities: "💡 Utilities", transport: "⛽ Transport",
  health: "💊 Health", shopping: "🛍️ Shopping", entertainment: "🎬 Entertainment", gifts: "🎁 Gifts", travel: "✈️ Travel",
  pets: "🐾 Pets", insurance: "🛡️ Insurance", other: "➕ Other",
};
type Sub = { endpoint: string; user_id: string; subscription: webpush.PushSubscription; prefs: Record<string, boolean> };
const rand = () => Math.random().toString(36).slice(2, 8);
const rands = (n: number) => "R" + Math.round(n).toLocaleString("en-ZA").replace(/,/g, " ");

function sast(d = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Johannesburg", year: "numeric", month: "2-digit", day: "2-digit" })
    .formatToParts(d).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
}
const addDays = (ds: string, n: number) => { const d = new Date(ds + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
function nextOccurrence(p: { month: number; day: number }, from: string) {
  const y = Number(from.slice(0, 4));
  for (const yy of [y, y + 1]) {
    const last = new Date(Date.UTC(yy, p.month, 0)).getUTCDate();
    const ds = `${yy}-${String(p.month).padStart(2, "0")}-${String(Math.min(p.day, last)).padStart(2, "0")}`;
    if (ds >= from) return ds;
  }
  return "9999-12-31";
}
const MONTHS = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
const niceDate = (ds?: string | null) => { if (!ds) return ""; const d = new Date(ds + "T00:00:00Z"); return `${["Sun","Mon","Tue","Wed","Thu","Fri","Sat"][d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`; };
const addMonthsD = (ds: string, n: number) => { const d = new Date(ds + "T00:00:00Z"); const day = d.getUTCDate(); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + n);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate(); d.setUTCDate(Math.min(day, last)); return d.toISOString().slice(0, 10); };
const daysBetween = (a: string, b: string) => Math.round((new Date(b + "T00:00:00Z").getTime() - new Date(a + "T00:00:00Z").getTime()) / 86400000);
// Recurring events: does an occurrence START on ds? Does one COVER ds (multi-day)?
type Ev = { date: string; end_date?: string | null; repeat?: string | null; repeat_until?: string | null };
function startsOn(e: Ev, ds: string) {
  if (ds < e.date || (e.repeat_until && ds > e.repeat_until)) return false;
  const rep = e.repeat || "none"; if (rep === "none") return ds === e.date;
  const step = ({ daily: 1, weekly: 7, fortnightly: 14 } as Record<string, number>)[rep];
  if (step) return daysBetween(e.date, ds) % step === 0;
  const m = rep === "yearly" ? 12 : 1; const months = (Number(ds.slice(0, 4)) - Number(e.date.slice(0, 4))) * 12 + Number(ds.slice(5, 7)) - Number(e.date.slice(5, 7));
  return months % m === 0 && addMonthsD(e.date, months) === ds;
}
function occursOn(e: Ev, ds: string) {
  const len = e.end_date && e.end_date > e.date ? daysBetween(e.date, e.end_date) : 0;
  for (let k = 0; k <= len; k++) { const d = new Date(ds + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() - k); if (startsOn(e, d.toISOString().slice(0, 10))) return true; }
  return false;
}

async function subs(kind: string, users?: string[]) {
  const { data } = await db.from("push_subscriptions").select("*");
  return ((data ?? []) as Sub[]).filter((s) => s.prefs?.[kind] !== false && (!users || users.includes(s.user_id)));
}
async function send(targets: Sub[], msg: { title: string; body: string; url?: string; tag?: string }) {
  let sent = 0;
  await Promise.all(targets.map(async (s) => {
    try { await webpush.sendNotification(s.subscription, JSON.stringify(msg), { TTL: 3600, urgency: "high" }); sent++; }
    catch (e) {
      const code = (e as { statusCode?: number }).statusCode;
      if (code === 404 || code === 410) await db.from("push_subscriptions").delete().eq("endpoint", s.endpoint);
      else console.error("push failed", code, (e as Error).message);
    }
  }));
  return sent;
}
async function profiles() { const { data } = await db.from("profiles").select("user_id,name"); return data ?? []; }

// ---- 1. Event reminders --------------------------------------------------
async function reminders() {
  const now = new Date(), soon = new Date(now.getTime() + 62 * 60000);
  const { data: once, error } = await db.from("events").update({ reminder_sent: true })
    .eq("repeat", "none").eq("reminder_sent", false).gt("start_at", now.toISOString()).lte("start_at", soon.toISOString()).select("*");
  if (error) throw error;
  const events = (once ?? []).map((e) => ({ ...e, at: new Date(e.start_at) }));
  // recurring events: today's / tomorrow's occurrence, once per occurrence (tracked in last_reminded)
  const { data: rec } = await db.from("events").select("*").neq("repeat", "none").not("start_time", "is", null);
  for (const e of rec ?? []) for (const d of [sast(now), addDays(sast(now), 1)]) {
    if (e.last_reminded === d || !startsOn(e, d)) continue;
    const at = new Date(`${d}T${String(e.start_time).slice(0, 8)}+02:00`);
    if (at > now && at <= soon) { await db.from("events").update({ last_reminded: d }).eq("id", e.id); events.push({ ...e, date: d, at }); }
  }
  let n = 0;
  for (const e of events) {
    const mins = Math.max(1, Math.round((e.at.getTime() - now.getTime()) / 60000));
    const users = e.who && e.who !== "both" ? [e.who] : undefined;
    n += await send(await subs("events", users), {
      title: `📅 ${e.title} ${mins >= 55 ? "in 1 hour" : `in ${mins} min`}`,
      body: [String(e.start_time).slice(0, 5), e.location].filter(Boolean).join(" · "),
      url: `./#/calendar/${e.date}`, tag: `ev-${e.id}`,
    });
  }
  return n;
}

// ---- 2. Morning summary ----------------------------------------------------
async function digest() {
  const today = sast(), tomorrow = addDays(today, 1), inWeek = addDays(today, 7);
  const [{ data: tasks }, { data: people }, { data: trips }, { data: events }, ps, { data: docs }] = await Promise.all([
    db.from("tasks").select("*").eq("done", false).lte("due", today),
    db.from("people").select("*"),
    db.from("trips").select("*").eq("start_date", tomorrow),
    db.from("events").select("*").lte("date", today),
    profiles(),
    db.from("documents").select("title,expires_on,owner").in("expires_on", [today, addDays(today, 7), addDays(today, 30), addDays(today, 60)]),
  ]);
  const dates: string[] = [];
  for (const d of docs ?? []) {
    const n = daysBetween(today, d.expires_on);
    dates.push(`⚠️ ${d.title} ${n === 0 ? "expires TODAY" : `expires in ${n} days`} – renew?`);
  }
  for (const p of people ?? []) {
    const d = nextOccurrence(p, today);
    const what = p.kind === "birthday" ? `🎂 ${p.name}'s birthday` : p.kind === "anniversary" ? `💍 ${p.name}` : `⭐ ${p.name}`;
    if (d === today) dates.push(`${what} is TODAY`);
    else if (d === tomorrow) dates.push(`${what} is tomorrow`);
    else if (d === inWeek) dates.push(`${what} is in a week – gift? 🎁`);
  }
  let n = 0;
  for (const s of await subs("digest")) {
    const mine = (tasks ?? []).filter((t) => !t.assignee || t.assignee === s.user_id);
    const evs = (events ?? []).filter((e) => occursOn(e, today) && (!e.who || e.who === "both" || e.who === s.user_id));
    const lines: string[] = [];
    if (evs.length) lines.push(`📅 Today: ${evs.map((e) => (e.start_time ? String(e.start_time).slice(0, 5) + " " : "") + e.title).join(", ")}`);
    if (mine.length) lines.push(`✅ ${mine.length} chore${mine.length > 1 ? "s" : ""}: ${mine.slice(0, 3).map((t) => t.title).join(", ")}${mine.length > 3 ? "…" : ""}`);
    lines.push(...dates);
    for (const t of trips ?? []) lines.push(`✈️ ${t.name} starts tomorrow – packed? 🧳`);
    if (!lines.length) continue;                       // nothing to say: no notification
    const name = ps.find((p) => p.user_id === s.user_id)?.name ?? "";
    n += await send([s], { title: `☀️ Goeie môre${name ? ", " + name : ""}!`, body: lines.join("\n"), url: "./#/home", tag: `digest-${today}` });
  }
  return n;
}

// ---- 3. Budget alert --------------------------------------------------------
async function budget(txId: string) {
  const { data: tx } = await db.from("transactions").select("*").eq("id", txId).maybeSingle();
  if (!tx || tx.type !== "expense") return 0;
  const { data: b } = await db.from("budgets").select("*").eq("category", tx.category).maybeSingle();
  if (!b) return 0;
  const month = String(tx.date).slice(0, 7);
  const end = addDays(month + "-28", 4).slice(0, 7) + "-01";
  const { data: rows } = await db.from("transactions").select("amount").eq("type", "expense").eq("category", tx.category).gte("date", month + "-01").lt("date", end);
  const spent = (rows ?? []).reduce((a, r) => a + Number(r.amount), 0);
  const before = spent - Number(tx.amount), limit = Number(b.amount);
  if (!(before <= limit && spent > limit)) return 0;  // only the moment it tips over
  const who = (await profiles()).find((p) => p.user_id === tx.paid_by)?.name;
  return await send(await subs("budget"), {
    title: `💸 ${CATS[tx.category] ?? tx.category} is over budget`,
    body: `${rands(spent)} of ${rands(limit)} this month${who ? ` (last: ${who}, ${rands(Number(tx.amount))})` : ""}`,
    url: "./#/money", tag: `budget-${tx.category}-${month}-${rand()}`,
  });
}

// ---- 4. "Something was added" – notify the other partner ------------------
const ADDED_TABLES = ["events", "tasks", "list_items", "ideas", "trips", "people", "goals"];
async function added(table: string, id: string, by?: string | null) {
  if (!ADDED_TABLES.includes(table)) return 0;
  const { data: r } = await db.from(table).select("*").eq("id", id).maybeSingle();
  if (!r) return 0;
  const creator = by ?? r.created_by;
  const name = (await profiles()).find((p) => p.user_id === creator)?.name || "Jou maat";
  let title = "", body = "", url = "./#/home";
  switch (table) {
    case "events":
      title = `📅 ${name} added: ${r.title}`;
      body = [niceDate(r.date), r.start_time ? String(r.start_time).slice(0, 5) : "", r.location].filter(Boolean).join(" · ");
      url = `./#/calendar/${r.date}`; break;
    case "tasks":
      title = `✅ ${name} added a chore: ${r.title}`;
      body = r.due ? `Due ${niceDate(r.due)}` : ""; url = "./#/tasks"; break;
    case "list_items": {
      const { data: l } = await db.from("lists").select("id,name,emoji").eq("id", r.list_id).maybeSingle();
      title = `${l?.emoji ?? "🛒"} ${name} added to ${l?.name ?? "a list"}`;
      body = [r.text, r.qty].filter(Boolean).join(" · "); url = l ? `./#/list/${l.id}` : "./#/lists"; break;
    }
    case "ideas":
      title = r.kind === "bucket" ? `🌍 ${name} added to the bucket list` : `💡 ${name} added a date idea`;
      body = r.title; url = "./#/ideas"; break;
    case "trips":
      title = `✈️ ${name} added a trip: ${r.name}`;
      body = [r.destination, r.start_date ? niceDate(r.start_date) : ""].filter(Boolean).join(" · "); url = `./#/trip/${r.id}`; break;
    case "people":
      title = `🎂 ${name} added ${r.name}`;
      body = `${r.kind === "anniversary" ? "Anniversary" : r.kind === "birthday" ? "Birthday" : "Date"}: ${r.day} ${MONTHS[r.month - 1]}`; url = `./#/person/${r.id}`; break;
    case "goals":
      title = `🎯 ${name} added a savings goal: ${r.name}`;
      body = `Target ${rands(Number(r.target))}`; url = "./#/goals"; break;
  }
  const targets = (await subs("added")).filter((s) => s.user_id !== creator);
  return await send(targets, { title, body, url, tag: `add-${table}-${id}` });
}

Deno.serve(async (req) => {
  try {
    const cfg = await config();
    if (!cfg.cron_secret || req.headers.get("x-cron-secret") !== cfg.cron_secret) return new Response("unauthorised", { status: 401 });
    const body = await req.json().catch(() => ({}));
    const sent = body.type === "digest" ? await digest()
      : body.type === "budget" ? await budget(body.transaction_id)
      : body.type === "added" ? await added(body.table, body.id, body.by)
      : await reminders();
    return Response.json({ ok: true, sent });
  } catch (e) {
    console.error(e);
    return Response.json({ ok: false, error: String(e) }, { status: 500 });
  }
});
