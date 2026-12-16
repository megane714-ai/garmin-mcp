/**
 * The home page: a phone-friendly overview that can be added to the iPhone home screen (no app store needed).
 * It shows this week's progress per muscle group, the latest result of every Garmin plan, plans whose weight needs updating,
 * next week's schedule, body composition and the goals. Charts are plain HTML/SVG (no scripts).
 *
 * Sign-in: the admin password once; then a signed cookie (30 days) opens the page without typing it again.
 */

import { loadBodyComps, type BodyComp } from "./bodycomp";
import { japanTime } from "./report-settings";
import { groupByPlan, planUpdates, withAdvice, type PlanUpdate } from "./plan-updates";
import {
  ACTION_LABEL,
  EXPECTED_GROUPS,
  adviseExercises,
  applyAliases,
  buildNextWeekPlan,
  describeSets,
  groupProgress,
  loadAliases,
  loadExerciseSettings,
  loadGoals,
  loadGroupPlacement,
  loadGroupTargets,
  loadPlanWeek,
  loadRoutine,
  loadWorkouts,
  shiftDate,
  splitMixedWorkouts,
  loadGroupOverrides,
  type ExerciseAdvice,
  type KvLike,
  type StoredWorkout,
} from "./weekly-report";

export interface HomeEnv {
  MCP_ADMIN_PASSWORD?: string;
}

const COOKIE = "home_session";
const MAX_AGE = 30 * 86400;
const FAIL_KEY = "home:fails";
const ICON_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAALQAAAC0CAIAAACyr5FlAAAC+0lEQVR42u3cu5HTUBSA4es7zh2ahAJwQEAHtEEZFEIZtEEHBBtAAZuwIRVAsAOzMFrttazXPef7I2bQeuyrz0fyQz6czpciDVUtgeAQHIJDcAgOwSE4BIfgEBwSHIJDcAgOwSE4BIfgEByCQ4JDcAgOwSE4BIfgEByCQ3BIcAgOwSE4BIfgEByCQ3AIDsEhwSE4BIfgEByCQ3AIDsEhOCQ49HLH2W/xzeev4xt8//DOunextnXle9+4jfawtnXle89HR2tb17/3fPSytk5IBYfgEByCQ3AIDsEhOASHik9lN+vXpy/P/dfh4/sM+2C3K3Dc56I83SAwkcYVcFiRc44/ffvxc66nV9SxMWGtTA7BITgEh+AQHIJDcEhwCA7BIThU0n6fo2S9dnKrj9NMDsEhOASH4BAcgkNwCA4JDsEhOFTSfvAW8xexd38ln8khOASH4BAcgkNwCA7BITgEhwSHOsBxeXVq3DLqj9S2P672tTI5VOJ/ZP/41Mn82+etK7DRpcLHjqZrbCLOOeSEVHAIDsEhwSE4BIfgEByKiOPaKxZjXuFYdnE16FxrWzd5DGR0sbZ1/cdARi9rezidL9ZdTkgFh+AY6eH+7uH+zt6FY0DG4L+VHQcZcEzkorw4OIDjahnQpMZh98NBT/Ejtbfu+PPrt7OD+HtrjzducnQsY97hkfMVcg18sFjuKZ7ER7RzjnEQ03bq4F9leIe+xj6gLH1+ENtHDX+qcePufHH7wD5q+Nel8w6PwVuL6qNmONWYvC8Ht3zORzwiC35NcLXFapHx352Zdgx6+le7orDQqVVNNTOu2rVbvU52WOnvuTX4Uig2kdr1zr5l34wPhvajRmAfNc8wuGUvjv9tVB+5rltpfHdk8psoJke6M4+cMly3MjAkfPMjL441z1TgcDUDHCmHR+axYXL8MzCMDThaR0LysWFyeJEChzc94RAciw8PYwMOwXH9tzSwgMPRpPjIXiaH4BAcgkNwCA7BITgEhwSH4BAcgkPb9Rvfx/kY/bXNBwAAAABJRU5ErkJggg==";

const escapeHtml = (v: unknown): string => String(v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const kgText = (kg: number): string => `${Math.round(kg * 100) / 100}kg`;

// ---------------------------------------------------------------- sign-in (signed cookie)

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function sameText(a: string, b: string): Promise<boolean> {
  const [x, y] = await Promise.all([hmacHex("cmp", a), hmacHex("cmp", b)]);
  return x === y;
}

export async function makeSession(password: string, now: Date): Promise<string> {
  const expires = Math.floor(now.getTime() / 1000) + MAX_AGE;
  return `${expires}.${await hmacHex(password, `home:${expires}`)}`;
}

export async function sessionValid(cookieHeader: string | null, password: string, now: Date): Promise<boolean> {
  const raw = (cookieHeader ?? "").split(";").map((s) => s.trim()).find((s) => s.startsWith(`${COOKIE}=`));
  if (!raw) return false;
  const [expires, sig] = raw.slice(COOKIE.length + 1).split(".");
  if (!expires || !sig || !/^\d+$/.test(expires) || Number(expires) < now.getTime() / 1000) return false;
  return sameText(sig, await hmacHex(password, `home:${expires}`));
}

// ---------------------------------------------------------------- data

interface ExerciseRow {
  exercise: string;
  sets: string;
  trend: number[];
  change: string;
  advice?: ExerciseAdvice;
}
interface PlanCard {
  plan: string;
  date: string;
  sessions: number;
  rows: ExerciseRow[];
  stale: PlanUpdate[];
}

export interface HomeData {
  today: string;
  weekStart: string;
  progress: ReturnType<typeof groupProgress>;
  plans: PlanCard[];
  updates: PlanUpdate[];
  nextWeek: ReturnType<typeof buildNextWeekPlan>;
  body: BodyComp[];
  goals: Awaited<ReturnType<typeof loadGoals>>;
  holds: { exercise: string; label: string }[];
}

function mondayOf(date: string): string {
  const day = new Date(`${date}T00:00:00Z`).getUTCDay(); // 0 = Sunday
  return shiftDate(date, -((day + 6) % 7));
}

function workingKg(sets: { reps: number | null; weightKg: number | null }[]): number | null {
  const counts = new Map<number, number>();
  for (const s of sets) if (typeof s.reps === "number" && s.reps > 0 && typeof s.weightKg === "number" && s.weightKg > 0) counts.set(s.weightKg, (counts.get(s.weightKg) ?? 0) + 1);
  let best: number | null = null;
  let n = 0;
  for (const [kg, c] of counts) if (c > n || (c === n && best !== null && kg > best)) [best, n] = [kg, c];
  return best;
}

export async function gatherHome(kv: KvLike, now: Date): Promise<HomeData> {
  const today = japanTime(now).date;
  const since = shiftDate(today, -60);
  const [raw, aliases, overrides, settings, targets, placement, planWeek, routine, goals, body] = await Promise.all([
    loadWorkouts(kv, since),
    loadAliases(kv),
    loadGroupOverrides(kv),
    loadExerciseSettings(kv),
    loadGroupTargets(kv),
    loadGroupPlacement(kv),
    loadPlanWeek(kv),
    loadRoutine(kv),
    loadGoals(kv),
    loadBodyComps(kv),
  ]);
  const named = applyAliases(raw, aliases); // the watch's plans, with the exercise names tidied
  const split = splitMixedWorkouts(named, overrides); // by muscle group, for the weekly volume and advice
  const weekStart = mondayOf(today);
  const advice = adviseExercises(split, settings, today);
  const updates = withAdvice(planUpdates(named), advice);

  const plans: PlanCard[] = groupByPlan(named)
    .slice(0, 12)
    .map(({ plan, sessions }) => {
      const latest = sessions[0]!;
      const before = sessions[1];
      const rows: ExerciseRow[] = latest.exercises
        .filter((e) => e.sets.some((s) => typeof s.reps === "number" && s.reps > 0))
        .map((e) => {
          const history = sessions
            .map((w) => workingKg(w.exercises.find((x) => x.exercise === e.exercise)?.sets ?? []))
            .filter((v): v is number => v !== null)
            .reverse()
            .slice(-8);
          const prevKg = before ? workingKg(before.exercises.find((x) => x.exercise === e.exercise)?.sets ?? []) : null;
          const nowKg = workingKg(e.sets);
          const change = prevKg !== null && nowKg !== null && nowKg !== prevKg ? `${nowKg > prevKg ? "▲" : "▼"}${kgText(Math.abs(nowKg - prevKg))}` : prevKg !== null && nowKg !== null ? "＝" : "";
          return { exercise: e.exercise, sets: describeSets(e.sets.filter((s) => typeof s.reps === "number" && s.reps > 0)), trend: history, change, advice: advice.find((a) => a.exercise === e.exercise) };
        });
      return { plan, date: latest.date, sessions: sessions.length, rows, stale: updates.filter((u) => u.plan === plan) };
    });

  const holds = Object.entries(settings)
    .filter(([, v]) => v.holdUntil && v.holdUntil >= today)
    .map(([exercise, v]) => ({ exercise, label: `${v.holdUntil!.slice(5).replace("-", "/")}まで` }));

  return {
    today,
    weekStart,
    progress: groupProgress(split.filter((w) => w.date >= weekStart), targets),
    plans,
    updates,
    nextWeek: buildNextWeekPlan(today, planWeek, routine, targets, placement, split),
    body: body.slice(-3),
    goals,
    holds,
  };
}

/** The plans whose weight probably needs updating (for the Telegram notice). */
export async function currentPlanUpdates(kv: KvLike, now: Date): Promise<PlanUpdate[]> {
  const today = japanTime(now).date;
  const [raw, aliases, overrides, settings] = await Promise.all([loadWorkouts(kv, shiftDate(today, -60)), loadAliases(kv), loadGroupOverrides(kv), loadExerciseSettings(kv)]);
  const named = applyAliases(raw, aliases);
  return withAdvice(planUpdates(named), adviseExercises(splitMixedWorkouts(named, overrides), settings, today));
}

// ---------------------------------------------------------------- html

const CSS = `
:root{--bg:#f4f6fb;--card:#fff;--ink:#0f172a;--sub:#64748b;--line:#e2e8f0;--accent:#0284c7;--ok:#16a34a;--warn:#d97706;--warnbg:#fffbeb;--bar:#e2e8f0}
@media (prefers-color-scheme:dark){:root{--bg:#0b1220;--card:#131c2e;--ink:#f1f5f9;--sub:#94a3b8;--line:#243049;--accent:#38bdf8;--ok:#4ade80;--warn:#fbbf24;--warnbg:#2a2110;--bar:#243049}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 system-ui,-apple-system,"Hiragino Sans",sans-serif;padding:max(12px,env(safe-area-inset-top)) 14px 40px}
main{max-width:34rem;margin:0 auto}h1{font-size:20px;margin:6px 0 2px}h2{font-size:15px;margin:22px 0 8px;color:var(--sub);letter-spacing:.04em}
.sub{color:var(--sub);font-size:13px}.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:12px 14px;margin:8px 0}
.warn{background:var(--warnbg);border-color:var(--warn)}.warn b{color:var(--warn)}
.row{display:flex;align-items:center;gap:10px;margin:7px 0}.row .name{width:3.6rem;font-weight:600}.row .num{width:4.4rem;text-align:right;font-size:13px;color:var(--sub);font-variant-numeric:tabular-nums}
.bar{flex:1;height:12px;background:var(--bar);border-radius:6px;overflow:hidden}.bar i{display:block;height:100%;background:var(--accent);border-radius:6px}.bar i.done{background:var(--ok)}
.chips{display:flex;flex-wrap:wrap;gap:6px;margin-top:4px}.chip{font-size:12px;padding:2px 8px;border-radius:999px;background:var(--bar);color:var(--ink)}
.chip.up{background:var(--ok);color:#fff}.chip.hold{background:var(--warn);color:#111}.chip.gray{background:var(--bar);color:var(--sub)}
details{margin:8px 0}summary{cursor:pointer;list-style:none;padding:12px 14px;background:var(--card);border:1px solid var(--line);border-radius:14px;font-weight:600;display:flex;justify-content:space-between;align-items:center}
summary::-webkit-details-marker{display:none}summary span{font-weight:400;font-size:13px;color:var(--sub)}
details[open] summary{border-bottom-left-radius:0;border-bottom-right-radius:0}
.ex{padding:10px 14px;background:var(--card);border:1px solid var(--line);border-top:none}.ex:last-child{border-radius:0 0 14px 14px}
.ex .top{display:flex;justify-content:space-between;gap:8px;align-items:baseline}.ex .nm{font-weight:600;font-size:15px}.ex .sets{font-size:13px;color:var(--sub);margin-top:2px}
.up-t{color:var(--ok)}.dn-t{color:var(--warn)}svg.sp{vertical-align:middle}
.days{display:grid;grid-template-columns:repeat(auto-fill,minmax(7.6rem,1fr));gap:8px}.day{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:8px 10px;font-size:13px}.day b{font-size:14px}
.big{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;text-align:center}.big div{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:10px 4px}.big b{display:block;font-size:20px}
.links{display:grid;grid-template-columns:1fr 1fr;gap:8px}.links a{display:block;text-align:center;padding:12px 6px;background:var(--card);border:1px solid var(--line);border-radius:12px;color:var(--accent);text-decoration:none;font-weight:600}
input,button{font-size:16px;padding:.7rem;width:100%;margin:.3rem 0;border-radius:10px;border:1px solid var(--line);background:var(--card);color:var(--ink)}button{background:var(--accent);color:#fff;border:none;font-weight:600}
`;

function spark(values: number[]): string {
  if (values.length < 2) return "";
  const min = Math.min(...values);
  const max = Math.max(...values);
  const w = 64;
  const h = 22;
  const pts = values.map((v, i) => `${Math.round((i / (values.length - 1)) * w)},${max === min ? h / 2 : Math.round(h - 2 - ((v - min) / (max - min)) * (h - 4))}`).join(" ");
  const [lx, ly] = pts.split(" ").pop()!.split(",");
  return `<svg class="sp" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" aria-hidden="true"><polyline points="${pts}" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" opacity=".7"/><circle cx="${lx}" cy="${ly}" r="2.6" fill="currentColor"/></svg>`;
}

const shortDate = (d: string): string => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;

function adviceChip(a?: ExerciseAdvice): string {
  if (!a) return "";
  const cls = a.action === "increase" ? "up" : a.action === "add_reps" ? "gray" : "hold";
  const next = a.action === "increase" && a.nextWeightKg !== null ? ` ${kgText(a.nextWeightKg)}` : "";
  return `<span class="chip ${cls}">${escapeHtml(ACTION_LABEL[a.action])}${next}</span>`;
}

export function renderHome(d: HomeData): string {
  const progress = d.progress
    .map((g) => `<div class="row"><span class="name">${escapeHtml(g.group)}</span><span class="bar"><i class="${g.percent >= 100 ? "done" : ""}" style="width:${Math.min(100, g.percent)}%"></i></span><span class="num">${g.setsSoFar}/${g.targetSets}</span></div>`)
    .join("");

  const updates = d.updates.length
    ? d.updates
        .map((u) => `<div class="card warn"><b>プランを更新してください</b><div style="margin-top:4px"><b style="color:var(--ink)">${escapeHtml(u.exercise)}</b>　${escapeHtml(u.plan)}</div><div>${kgText(u.planKg)} → <b style="color:var(--ink)">${kgText(u.newKg)}</b></div><div class="sub">${escapeHtml(u.reason)}</div></div>`)
        .join("")
    : `<div class="card"><span class="up-t">✔</span> 更新が必要なプランはありません。</div>`;

  const plans = d.plans
    .map((p, i) => {
      const rows = p.rows
        .map(
          (r) => `<div class="ex"><div class="top"><span class="nm">${escapeHtml(r.exercise)}</span><span class="${r.change.startsWith("▲") ? "up-t" : r.change.startsWith("▼") ? "dn-t" : "sub"}">${escapeHtml(r.change)} ${spark(r.trend)}</span></div><div class="sets">${escapeHtml(r.sets)}</div><div class="chips">${adviceChip(r.advice)}${p.stale.some((u) => u.exercise === r.exercise) ? `<span class="chip hold">プラン更新</span>` : ""}</div></div>`,
        )
        .join("");
      return `<details${i === 0 ? " open" : ""}><summary>${escapeHtml(p.plan)}<span>${shortDate(p.date)} ${p.stale.length ? `・<b style="color:var(--warn)">更新${p.stale.length}</b>` : ""}</span></summary>${rows || `<div class="ex sub">記録された種目がありません。</div>`}</details>`;
    })
    .join("");

  const days = d.nextWeek.days.length
    ? d.nextWeek.days
        .map(
          (x) =>
            `<div class="day"><b>${shortDate(x.date)}（${escapeHtml(x.weekday)}）</b><br><span class="sub">${x.kind === "gym" ? "ジム" : `自宅${x.role ? ` ${x.role}` : ""}`}・${escapeHtml(x.suggestedSlot)}</span><br>${x.groups.map((g) => `${escapeHtml(g.group)}${g.targetSets}`).join(" ")}</div>`,
        )
        .join("")
    : `<div class="card sub">来週の予定は、まだありません。</div>`;

  const latest = d.body[d.body.length - 1];
  const prev = d.body.length > 1 ? d.body[d.body.length - 2] : undefined;
  const delta = (a: number | null | undefined, b: number | null | undefined, unit: string): string => (typeof a === "number" && typeof b === "number" && a !== b ? `<span class="${a > b ? "up-t" : "dn-t"}" style="font-size:12px">${a > b ? "▲" : "▼"}${Math.round(Math.abs(a - b) * 10) / 10}${unit}</span>` : "");
  const body = latest
    ? `<div class="big"><div><span class="sub">体重</span><b>${latest.weightKg}<small>kg</small></b>${delta(latest.weightKg, prev?.weightKg, "")}</div><div><span class="sub">体脂肪率</span><b>${latest.bodyFatPercent ?? "－"}<small>%</small></b>${delta(latest.bodyFatPercent, prev?.bodyFatPercent, "")}</div><div><span class="sub">筋肉量</span><b>${latest.muscleMassKg ?? "－"}<small>kg</small></b>${delta(latest.muscleMassKg, prev?.muscleMassKg, "")}</div></div><div class="sub" style="margin-top:6px">${latest.date}の測定（${escapeHtml(latest.device)}）。写真は、Telegramのボットに送ります。</div>`
    : `<div class="card sub">体組成の記録がありません。用紙の写真をTelegramのボットに送ると、ここに表示されます。</div>`;

  const goals = (["short", "mid", "long"] as const)
    .map((k) => {
      const g = d.goals[k];
      if (!g) return "";
      const label = k === "short" ? "短期" : k === "mid" ? "中期" : "長期";
      return `<div class="card"><span class="chip gray">${label}</span> <b>${escapeHtml(g.title)}</b><div class="sub">${shortDate(g.startDate)}〜${shortDate(g.endDate)}${g.targetWeightKg ? `・目標体重 ${g.targetWeightKg}kg` : ""}</div></div>`;
    })
    .join("");

  const holds = d.holds.length ? `<div class="sub" style="margin-top:6px">重量を据え置き中：${d.holds.map((h) => `${escapeHtml(h.exercise)}（${h.label}）`).join("、")}</div>` : "";

  return `<h1>健康管理</h1><div class="sub">${shortDate(d.today)}時点・今週は${shortDate(d.weekStart)}（月）から</div>
<h2>今週の部位別セット数</h2><div class="card">${progress}</div>
<h2>プランの更新</h2>${updates}${holds}
<h2>プラン別の最新成績</h2>${plans || `<div class="card sub">記録がありません。</div>`}
<h2>来週の予定</h2><div class="days">${days}</div>
<h2>体組成</h2>${body}
<h2>目標</h2>${goals || `<div class="card sub">目標が未設定です。</div>`}
<h2>設定・入力</h2><div class="links"><a href="/report/log">ジム記録</a><a href="/report/exercises">種目の設定</a><a href="/report/plan">来週の予定</a><a href="/report/targets">部位の目標</a><a href="/report/goals">目標</a><a href="/report/suggest">提案</a><a href="/report/run">実行</a><a href="/report/settings">送信の設定</a></div>`;
}

const HEAD = `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>健康管理</title>
<link rel="manifest" href="/report/home.webmanifest"><link rel="apple-touch-icon" href="/report/home-icon.png"><meta name="apple-mobile-web-app-capable" content="yes"><meta name="mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-title" content="健康管理"><meta name="apple-mobile-web-app-status-bar-style" content="black-translucent"><meta name="theme-color" content="#0b1220"><style>${CSS}</style></head><body><main>`;

function html(body: string, status = 200, cookie?: string): Response {
  const headers: Record<string, string> = {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; manifest-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  };
  if (cookie) headers["Set-Cookie"] = cookie;
  return new Response(`${HEAD}${body}</main></body></html>`, { status, headers });
}

const loginForm = (message = ""): string =>
  `<h1>健康管理</h1><div class="sub">管理パスワードを、一度だけ入力してください（30日間、この端末で開けます）。</div>${message ? `<p><b>${escapeHtml(message)}</b></p>` : ""}<form method="post" action="/report/home"><input type="password" name="password" autocomplete="current-password" placeholder="管理パスワード" required><button>開く</button></form>`;

export const HOME_PATHS = ["/report/home", "/report/home.webmanifest", "/report/home-icon.png"];

/** Handles the home page, its manifest and its icon. */
export async function handleHome(request: Request, env: HomeEnv, kv: KvLike, now = new Date()): Promise<Response | null> {
  const path = new URL(request.url).pathname;
  if (!HOME_PATHS.includes(path)) return null;
  if (path === "/report/home.webmanifest") {
    return new Response(
      JSON.stringify({ name: "健康管理", short_name: "健康管理", start_url: "/report/home", scope: "/report/", display: "standalone", background_color: "#0b1220", theme_color: "#0b1220", lang: "ja", icons: [{ src: "/report/home-icon.png", sizes: "180x180", type: "image/png", purpose: "any" }] }),
      { headers: { "Content-Type": "application/manifest+json", "Cache-Control": "public, max-age=86400" } },
    );
  }
  if (path === "/report/home-icon.png") {
    const bytes = Uint8Array.from(atob(ICON_BASE64), (c) => c.charCodeAt(0));
    return new Response(bytes, { headers: { "Content-Type": "image/png", "Cache-Control": "public, max-age=604800" } });
  }
  const password = env.MCP_ADMIN_PASSWORD;
  if (!password) return html("<h1>未設定</h1><p>MCP_ADMIN_PASSWORD が、サーバーに見つかりません。</p>", 503);

  if (request.method === "POST") {
    const fails = Number((await kv.get(FAIL_KEY)) ?? "0");
    if (fails >= 5) return html("<h1>しばらくお待ちください</h1><p>パスワードの誤りが続いたため、15分間ロックしました。</p>", 429);
    const form = await request.formData();
    if (!(await sameText(String(form.get("password") ?? ""), password))) {
      await kv.put(FAIL_KEY, String(fails + 1), { expirationTtl: 900 });
      return html(loginForm("パスワードが違います。"), 401);
    }
    await kv.put(FAIL_KEY, "0", { expirationTtl: 60 });
    const cookie = `${COOKIE}=${await makeSession(password, now)}; Max-Age=${MAX_AGE}; Path=/report; HttpOnly; Secure; SameSite=Strict`;
    return html(renderHome(await gatherHome(kv, now)), 200, cookie);
  }
  if (request.method !== "GET") return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, POST" } });
  if (!(await sessionValid(request.headers.get("Cookie"), password, now))) return html(loginForm());
  return html(renderHome(await gatherHome(kv, now)));
}
// ---- END OF home.ts ----