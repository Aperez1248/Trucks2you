// Trucks2U alerts: a Supabase Edge Function that sends phone notifications to the right people.
// The app says what happened ({ event, job_id }); this function checks who is asking, works out
// who should hear about it from the database, and sends it to their phones. Nobody can pick the
// recipients or write the message from the app.
//
//   new       a foreman requested trucks      → drivers with a truck of a needed type, free that day: the company's own,
//                                                and approved outside drivers; and approved groups
//   ask       a group asked a driver          → that driver
//   setup     an outside driver sent paperwork → the foremen they work for
//   approved  a foreman approved them         → that driver and their group
//   note      a dispatch note was sent        → drivers on the job
//   trip      the trip was changed            → drivers on the job
//   accepted  a driver took a spot            → the company's foremen
//   left      a driver can't make it          → the company's foremen
//   ready     every truck has clocked out     → the company's foremen
//   test      "Send me a test"                → the person asking
//   remind    every hour from Supabase Cron   → at 6 PM California time, drivers booked for tomorrow
//                                                who haven't confirmed (needs the CRON_SECRET secret);
//                                                at 9 AM, outside drivers whose paperwork runs out in 30 or 7 days, or ran out
//
// Deploy in Supabase: Edge Functions → Deploy a new function → name it "notify", paste this file.
// Turn "Verify JWT" OFF: this function checks the sign-in itself, and the hourly reminder call has no sign-in.
// Secrets: the VAPID_* ones (already saved) and CRON_SECRET (set with npm run setup-reminders).
import webpush from "npm:web-push@3.6.7";
import { createClient } from "npm:@supabase/supabase-js@2.45.4";

const ALLOWED = ["https://aperez1248.github.io", "http://localhost:8080"];
webpush.setVapidDetails(Deno.env.get("VAPID_SUBJECT")!, Deno.env.get("VAPID_PUBLIC_KEY")!, Deno.env.get("VAPID_PRIVATE_KEY")!);
const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });

const cors = (origin: string | null) => ({
  "Access-Control-Allow-Origin": origin && ALLOWED.includes(origin) ? origin : ALLOWED[0],
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info, x-cron-secret",
  "Vary": "Origin",
});
const json = (body: unknown, status: number, h: Record<string, string>) => new Response(JSON.stringify(body), { status, headers: { ...h, "content-type": "application/json" } });
const clip = (v: unknown, n: number) => { const t = String(v ?? ""); return t.length > n ? t.slice(0, n - 1) + "…" : t; };

// "Tomorrow 6:00 AM", in California time
function when(day: string, start: string) {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(new Date());
  const [y, m, d] = day.split("-").map(Number), [ty, tm, td] = today.split("-").map(Number);
  const diff = Math.round((Date.UTC(y, m - 1, d) - Date.UTC(ty, tm - 1, td)) / 86400000);
  const label = diff === 0 ? "Today" : diff === 1 ? "Tomorrow" : new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
  const [h, mi] = String(start || "06:00").split(":").map(Number);
  return `${label} ${h % 12 || 12}:${String(mi).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
}
const KIND = ["Off haul", "Deliver asphalt", "Grindings out, asphalt in", "Deliver"];
const TYPE = { w10: "dump truck", sd: "super dump" } as Record<string, string>;

// Send one message to everyone on a list, on every phone they allowed
async function sendTo(ids: string[], msg: { title: string; body: string; url: string; tag: string }, ttl = 6) {
  const to = [...new Set(ids.filter(Boolean))]; if (!to.length) return 0;
  const { data: subs } = await db.from("push_subscriptions").select("endpoint, keys").in("user_id", to);
  let sent = 0;
  await Promise.all((subs || []).map(async s => {
    try { await webpush.sendNotification({ endpoint: s.endpoint, keys: s.keys } as webpush.PushSubscription, JSON.stringify(msg), { TTL: ttl * 3600 }); sent++; }
    catch (e) { const c = (e as { statusCode?: number }).statusCode; if (c === 404 || c === 410) await db.from("push_subscriptions").delete().eq("endpoint", s.endpoint); }
  }));
  return sent;
}
const peopleOf = async (companies: string[], role: string) => companies.length ? ((await db.from("profiles").select("user_id").in("company_id", companies).eq("role", role).eq("status", "approved")).data || []).map(p => p.user_id as string) : [];
const DOC = { registration: "truck registration", insurance: "insurance", permit: "motor carrier permit", wcomp: "workers' comp", license: "license", medical: "medical card" } as Record<string, string>;

// 9 AM in California: paperwork that runs out in 30 or 7 days, or ran out yesterday → the driver and the foremen
async function paperwork() {
  const la = new Date(new Date().toLocaleString("en-US", { timeZone: "America/Los_Angeles" }));
  if (la.getHours() !== 9) return { skipped: "not 9 AM in California" };
  const on = (n: number) => new Date(Date.UTC(la.getFullYear(), la.getMonth(), la.getDate() + n)).toISOString().slice(0, 10);
  const words = { [on(30)]: "runs out in 30 days", [on(7)]: "runs out in 7 days", [on(-1)]: "ran out yesterday" } as Record<string, string>;
  const { data: docs } = await db.from("hauler_docs").select("company_id, kind, expires_on").in("expires_on", Object.keys(words));
  let sent = 0;
  for (const d of docs || []) {
    const { data: links } = await db.from("haulers").select("contractor_id").eq("company_id", d.company_id).in("status", ["approved", "review"]);
    if (!links?.length) continue;
    const { data: who } = await db.from("profiles").select("user_id, full_name").eq("company_id", d.company_id).eq("status", "approved");
    const what = `${DOC[d.kind] || d.kind} ${words[d.expires_on]}`, name = who?.[0]?.full_name || "An outside driver", out = d.expires_on === on(-1);
    sent += await sendTo((who || []).map(p => p.user_id), { title: `Your ${what}`, body: out ? "Update it in Trucks2U to see open jobs again." : "Update it in Trucks2U so you don't miss jobs.", url: "./", tag: `doc-${d.kind}` }, 12);
    sent += await sendTo(await peopleOf(links.map(l => l.contractor_id), "contractor"), { title: `${name}: ${what}`, body: out ? "They can't take new jobs until it's updated." : "They got a reminder too.", url: "./", tag: `doc-${d.company_id}-${d.kind}` }, 12);
  }
  return { sent };
}

// Night-before reminders: at 6 PM in California, each driver booked for tomorrow who hasn't confirmed
async function remind(force: boolean) {
  const la = new Date(new Date().toLocaleString("en-US", { timeZone: "America/Los_Angeles" }));
  if (!force && la.getHours() !== 18) return { skipped: "not 6 PM in California" };
  const t = new Date(la); t.setDate(t.getDate() + 1);
  const tomorrow = `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, "0")}-${String(t.getDate()).padStart(2, "0")}`;
  const { data: rows } = await db.from("assignments").select("driver_id, jobs!inner(id, day, start_time, site_name, status)")
    .eq("jobs.day", tomorrow).eq("status", "assigned").eq("confirmed", false).not("driver_id", "is", null);
  let sent = 0, people = 0;
  for (const r of (rows || []).filter((x: { jobs: { status: string } }) => x.jobs.status !== "cancelled")) {
    const j = r.jobs as { id: string; day: string; start_time: string; site_name: string };
    const msg = { title: `${when(j.day, j.start_time)}: are you still coming?`, body: `${j.site_name}. Tap to confirm, or say you can't make it.`, url: `./#job=${j.id}`, tag: `remind-${j.id}` };
    const { data: subs } = await db.from("push_subscriptions").select("endpoint, keys").eq("user_id", r.driver_id);
    people++;
    for (const s of subs || []) {
      try { await webpush.sendNotification({ endpoint: s.endpoint, keys: s.keys } as webpush.PushSubscription, JSON.stringify(msg), { TTL: 12 * 3600 }); sent++; }
      catch (e) { const c = (e as { statusCode?: number }).statusCode; if (c === 404 || c === 410) await db.from("push_subscriptions").delete().eq("endpoint", s.endpoint); }
    }
  }
  return { day: tomorrow, people, sent };
}

Deno.serve(async req => {
  const origin = req.headers.get("origin"), h = cors(origin);
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: h });
  if (req.method !== "POST") return json({ error: "Not allowed" }, 405, h);

  // The hourly call from Supabase Cron (night-before reminders). Only with the shared secret.
  const cronSecret = Deno.env.get("CRON_SECRET");
  if (req.headers.get("x-cron-secret")) {
    if (!cronSecret || req.headers.get("x-cron-secret") !== cronSecret) return json({ error: "Not allowed" }, 403, h);
    let b: { event?: string; force?: boolean } = {};
    try { b = await req.json(); } catch { /* empty body */ }
    if (b.event !== "remind") return json({ error: "Unknown event" }, 400, h);
    return json({ ...(await remind(!!b.force)), paperwork: await paperwork() }, 200, h);
  }

  // Who is asking (the signed-in person's token)
  const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  const { data: auth } = await db.auth.getUser(token);
  const uid = auth?.user?.id;
  if (!uid) return json({ error: "Sign in first" }, 401, h);
  const { data: me } = await db.from("profiles").select("user_id, full_name, role, company_id, status").eq("user_id", uid).maybeSingle();
  if (!me || me.status !== "approved") return json({ error: "Not approved" }, 403, h);

  let body: { event?: string; job_id?: string; company_id?: string };
  try { body = await req.json(); } catch { return json({ error: "Bad request" }, 400, h); }
  const ev = String(body.event || "");
  let to: string[] = [], msg: { title: string; body: string; url: string; tag: string };

  if (ev === "test") {
    to = [uid];
    msg = { title: "Trucks2U alerts are on", body: "You'll hear about new jobs, dispatch notes and trip changes here.", url: "./", tag: "test" };
  } else if (ev === "setup") {
    // An outside driver's paperwork is in: only for their own company, and only while it's waiting
    if (!me.company_id || body.company_id !== me.company_id) return json({ error: "Not yours" }, 403, h);
    const { data: links } = await db.from("haulers").select("contractor_id").eq("company_id", me.company_id).eq("kind", "truck").eq("status", "review");
    to = await peopleOf((links || []).map(l => l.contractor_id), "contractor");
    msg = { title: `${me.full_name} is ready to review`, body: "Check their paperwork in Trucks2U: Team, then Outside trucks.", url: "./", tag: `setup-${me.company_id}` };
  } else if (ev === "approved") {
    if (me.role !== "contractor") return json({ error: "Only the foreman" }, 403, h);
    const { data: link } = await db.from("haulers").select("company_id, group_id, status").eq("contractor_id", me.company_id).eq("company_id", String(body.company_id || "")).maybeSingle();
    if (!link || link.status !== "approved") return json({ error: "Not approved" }, 400, h);
    const { data: co } = await db.from("companies").select("name").eq("id", me.company_id).maybeSingle();
    const { data: who } = await db.from("profiles").select("user_id, full_name").eq("company_id", link.company_id).eq("status", "approved");
    const sent = await sendTo((who || []).map(p => p.user_id), { title: `${co?.name || "Your contractor"} approved you`, body: "Open Trucks2U to see jobs for your truck.", url: "./", tag: "approved" }, 24)
      + (link.group_id ? await sendTo(await peopleOf([link.group_id], "broker"), { title: `${who?.[0]?.full_name || "Your driver"} is approved`, body: `Ready to work for ${co?.name || "the contractor"}.`, url: "./", tag: `approved-${link.company_id}` }, 24) : 0);
    return json({ sent }, 200, h);
  } else {
    const { data: job } = await db.from("jobs")
      .select("id, ref, company_id, site_name, day, start_time, kind, kind_text, material, status, job_needs(truck_type, count), assignments(driver_id, status, truck_type, confirmed, created_at, start_at, start_time, start_name, trucks(unit))")
      .eq("id", String(body.job_id || "")).maybeSingle();
    if (!job) return json({ error: "No such job" }, 404, h);
    const sameCo = me.company_id === job.company_id;
    const foreman = sameCo && me.role === "contractor";
    const wasOn = (job.assignments || []).some((a: { driver_id: string }) => a.driver_id === uid);
    const onNow = (job.assignments || []).filter((a: { status: string }) => a.status !== "cancelled");
    const w = when(job.day, job.start_time), url = `./#job=${job.id}`, kind = job.kind_text || KIND[job.kind] || "Hauling";
    const what = job.material && (job.kind === 0 || job.kind === 3) ? `${kind} ${String(job.material).toLowerCase()}` : kind;
    const foremen = async () => ((await db.from("profiles").select("user_id").eq("company_id", job.company_id).eq("role", "contractor").eq("status", "approved")).data || []).map(p => p.user_id);
    const lastUpdate = async (kind: string) => (await db.from("job_updates").select("text, created_by, created_at").eq("job_id", job.id).eq("kind", kind).order("created_at", { ascending: false }).limit(1).maybeSingle()).data;

    if (ev === "new") {
      if (!foreman) return json({ error: "Only the foreman" }, 403, h);
      const needed = (job.job_needs || []).map((n: { truck_type: string }) => n.truck_type);
      const { data: trucks } = await db.from("trucks").select("driver_id, type").eq("company_id", job.company_id).eq("active", true).not("driver_id", "is", null);
      const { data: busy } = await db.from("assignments").select("driver_id, jobs!inner(day, status)").eq("jobs.day", job.day).neq("status", "cancelled");
      const busyIds = new Set((busy || []).filter((b: { jobs: { status: string } }) => b.jobs.status !== "cancelled").map((b: { driver_id: string }) => b.driver_id));
      const { data: ok } = await db.from("profiles").select("user_id").eq("company_id", job.company_id).eq("status", "approved");
      const okIds = new Set((ok || []).map(p => p.user_id));
      to = [...new Set((trucks || []).filter(t => needed.includes(t.type) && okIds.has(t.driver_id) && !busyIds.has(t.driver_id)).map(t => t.driver_id))];
      // Outside drivers this company approved (paperwork current), and its approved groups. If this part isn't set up, the company's own drivers still hear.
      const { data: links } = await db.from("haulers").select("company_id, kind").eq("contractor_id", job.company_id).eq("status", "approved");
      const good: string[] = [];
      for (const l of (links || []).filter(l => l.kind === "truck")) { const { data: yes } = await db.rpc("t2u_hauler_ok", { p_contractor: job.company_id, p_company: l.company_id }); if (yes) good.push(l.company_id); }
      if (good.length) {
        const { data: ot } = await db.from("trucks").select("driver_id, type").in("company_id", good).eq("active", true).not("driver_id", "is", null);
        to.push(...(ot || []).filter(t => needed.includes(t.type) && !busyIds.has(t.driver_id)).map(t => t.driver_id));
      }
      to.push(...await peopleOf((links || []).filter(l => l.kind === "group").map(l => l.company_id), "broker"));
      to = [...new Set<string>(to)];
      const n = (job.job_needs || []).reduce((s: number, x: { count: number }) => s + x.count, 0);
      const types = (job.job_needs || []).map((x: { truck_type: string; count: number }) => `${x.count} ${TYPE[x.truck_type] || x.truck_type}${x.count === 1 ? "" : "s"}`).join(", ");
      msg = { title: `New job: ${w}`, body: `${job.site_name} · ${what} · ${types || n + " trucks"}. Open Trucks2U to accept.`, url, tag: `job-${job.id}` };
    } else if (ev === "ask") {
      // A group just asked one of its drivers: the ask itself says who may hear about it
      if (me.role !== "broker") return json({ error: "Only the group" }, 403, h);
      const { data: ask } = await db.from("job_asks").select("created_at, trucks(driver_id, unit)").eq("job_id", job.id).eq("group_id", me.company_id).eq("company_id", String(body.company_id || "")).eq("status", "asked").maybeSingle();
      if (!ask || Date.now() - new Date(ask.created_at).getTime() > 10 * 60000) return json({ error: "Nothing new to send" }, 400, h);
      const t = ask.trucks as unknown as { driver_id: string; unit: string };
      to = [t.driver_id];
      msg = { title: `${me.full_name} asked you to take a job`, body: `${w} · ${job.site_name}. Open Trucks2U to say yes or no.`, url, tag: `ask-${job.id}` };
    } else if (ev === "booked") {
      // Named trucks the foreman just booked: each driver hears where and when to start, and confirms
      if (!foreman) return json({ error: "Only the foreman" }, 403, h);
      const fresh = onNow.filter((a: { status: string; confirmed: boolean; created_at: string; driver_id: string }) =>
        a.status === "assigned" && !a.confirmed && a.driver_id && Date.now() - new Date(a.created_at).getTime() < 10 * 60000);
      let sent = 0;
      const { data: subs } = await db.from("push_subscriptions").select("user_id, endpoint, keys").in("user_id", fresh.map((a: { driver_id: string }) => a.driver_id).filter((id: string) => id !== uid));
      await Promise.all(fresh.map(async (a: { driver_id: string; start_at: string; start_time: string | null; start_name: string | null; trucks?: { unit?: string } }) => {
        const where = a.start_at === "site" ? job.site_name : a.start_name || "the plant";
        const m = { title: `You're booked: ${when(job.day, a.start_time || job.start_time)}`, body: `Be at ${where}${a.trucks?.unit ? " with " + a.trucks.unit : ""}. ${job.site_name} · ${what}. Open Trucks2U to confirm.`, url, tag: `job-${job.id}` };
        for (const s of (subs || []).filter(x => x.user_id === a.driver_id)) {
          try { await webpush.sendNotification({ endpoint: s.endpoint, keys: s.keys } as webpush.PushSubscription, JSON.stringify(m), { TTL: 12 * 3600 }); sent++; }
          catch (e) { const c = (e as { statusCode?: number }).statusCode; if (c === 404 || c === 410) await db.from("push_subscriptions").delete().eq("endpoint", s.endpoint); }
        }
      }));
      return json({ sent, people: fresh.length }, 200, h);
    } else if (ev === "note" || ev === "trip") {
      if (!foreman) return json({ error: "Only the foreman" }, 403, h);
      const u = await lastUpdate(ev);
      if (!u || u.created_by !== uid || Date.now() - new Date(u.created_at).getTime() > 10 * 60000) return json({ error: "Nothing new to send" }, 400, h);
      to = onNow.map((a: { driver_id: string }) => a.driver_id).filter(Boolean);
      msg = ev === "trip"
        ? { title: `Trip changed · ${job.site_name}`, body: clip(String(u.text).replace(/^Trip changed:\s*/, ""), 220), url, tag: `trip-${job.id}` }
        : { title: `Dispatch · ${job.site_name}`, body: clip(u.text, 220), url, tag: `note-${job.id}` };
    } else if (ev === "accepted" || ev === "left" || ev === "ready") {
      if (!(sameCo || wasOn)) return json({ error: "Not your job" }, 403, h);
      to = await foremen();
      const mine = (job.assignments || []).find((a: { driver_id: string }) => a.driver_id === uid);
      const unit = mine?.trucks?.unit ? ` (${mine.trucks.unit})` : "";
      if (ev === "accepted") msg = { title: `${me.full_name}${unit} took a spot`, body: `${job.site_name} · ${w}. ${onNow.length} of ${(job.job_needs || []).reduce((s: number, x: { count: number }) => s + x.count, 0)} trucks booked.`, url, tag: `fill-${job.id}` };
      else if (ev === "left") msg = { title: `${me.full_name}${unit} can't make it`, body: `${job.site_name} · ${w}. The spot is open again.`, url, tag: `fill-${job.id}` };
      else {
        if (onNow.some((a: { status: string }) => a.status !== "done")) return json({ sent: 0, people: 0 }, 200, h);   // not every truck is out yet
        msg = { title: `Ready to approve · ${job.site_name}`, body: `Every truck clocked out. Check hours and tickets, then approve.`, url, tag: `ready-${job.id}` };
      }
    } else return json({ error: "Unknown event" }, 400, h);
  }

  to = to.filter(id => id && (ev === "test" || id !== uid));
  if (!to.length) return json({ sent: 0, people: 0 }, 200, h);
  const { data: subs } = await db.from("push_subscriptions").select("endpoint, keys").in("user_id", to);
  let sent = 0;
  await Promise.all((subs || []).map(async s => {
    try { await webpush.sendNotification({ endpoint: s.endpoint, keys: s.keys } as webpush.PushSubscription, JSON.stringify(msg), { TTL: 6 * 3600 }); sent++; }
    catch (e) { const c = (e as { statusCode?: number }).statusCode; if (c === 404 || c === 410) await db.from("push_subscriptions").delete().eq("endpoint", s.endpoint); }
  }));
  return json({ sent, people: to.length }, 200, h);
});
