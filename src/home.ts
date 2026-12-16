/**
 * The app screen: a phone-friendly, dark, tabbed overview that can be added to the iPhone home screen (no app store needed).
 *
 *   ホーム  today's condition, the week at a glance, what to train today, plan updates
 *   記録    history by date or by Garmin plan
 *   分析    volume, sets per muscle group, weight progress of an exercise, muscle recovery (an estimate)
 *   プラン  plans that need a new weight, next week's schedule
 *   体      body composition, goals
 *   設定    (the gear in the corner) links to every setting page
 *
 * Charts are plain SVG; there is no script. Each tab is its own address (?tab=...), so it works as a home-screen app.
 * Sign-in: the admin password once; then a signed cookie (30 days).
 */

import { loadBodyComps, evaluateBodyComp, type BodyComp } from "./bodycomp";
import { japanTime } from "./report-settings";
import { candidatePlans, gymContext, packForTime, READY_PERCENT } from "./today-plan";
import { groupByPlan, planUpdates, withAdvice, type PlanUpdate } from "./plan-updates";
import { estimateRecovery, latestCondition, type Condition } from "./recovery";
import {
  ACTION_LABEL,
  EXPECTED_GROUPS,
  adviseExercises,
  applyAliases,
  buildNextWeekPlan,
  describeSets,
  groupOfExercise,
  groupProgress,
  loadAliases,
  loadExerciseSettings,
  loadGoals,
  loadGroupOverrides,
  loadGroupPlacement,
  loadGroupTargets,
  loadPlanWeek,
  loadRoutine,
  loadWorkouts,
  shiftDate,
  splitMixedWorkouts,
  type ExerciseAdvice,
  type KvLike,
  type StoredWorkout,
} from "./weekly-report";

export interface HomeEnv {
  MCP_ADMIN_PASSWORD?: string;
}

export interface HomeHooks {
  /** Reads today's sleep / Body Battery / HRV from Garmin and keeps them (called when the saved ones are older than a few hours). */
  refreshCondition?: (now: Date) => Promise<void>;
}

const COOKIE = "home_session";
const MAX_AGE = 30 * 86400;
const FAIL_KEY = "home:fails";
const ICON_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAALQAAAC0CAIAAACyr5FlAAAC+0lEQVR42u3cu5HTUBSA4es7zh2ahAJwQEAHtEEZFEIZtEEHBBtAAZuwIRVAsAOzMFrttazXPef7I2bQeuyrz0fyQz6czpciDVUtgeAQHIJDcAgOwSE4BIfgEBwSHIJDcAgOwSE4BIfgEByCQ4JDcAgOwSE4BIfgEByCQ3BIcAgOwSE4BIfgEByCQ3AIDsEhwSE4BIfgEByCQ3AIDsEhOCQ49HLH2W/xzeev4xt8//DOunextnXle9+4jfawtnXle89HR2tb17/3fPSytk5IBYfgEByCQ3AIDsEhOASHik9lN+vXpy/P/dfh4/sM+2C3K3Dc56I83SAwkcYVcFiRc44/ffvxc66nV9SxMWGtTA7BITgEh+AQHIJDcEhwCA7BIThU0n6fo2S9dnKrj9NMDsEhOASH4BAcgkNwCA4JDsEhOFTSfvAW8xexd38ln8khOASH4BAcgkNwCA7BITgEhwSHOsBxeXVq3DLqj9S2P672tTI5VOJ/ZP/41Mn82+etK7DRpcLHjqZrbCLOOeSEVHAIDsEhwSE4BIfgEByKiOPaKxZjXuFYdnE16FxrWzd5DGR0sbZ1/cdARi9rezidL9ZdTkgFh+AY6eH+7uH+zt6FY0DG4L+VHQcZcEzkorw4OIDjahnQpMZh98NBT/Ejtbfu+PPrt7OD+HtrjzducnQsY97hkfMVcg18sFjuKZ7ER7RzjnEQ03bq4F9leIe+xj6gLH1+ENtHDX+qcePufHH7wD5q+Nel8w6PwVuL6qNmONWYvC8Ht3zORzwiC35NcLXFapHx352Zdgx6+le7orDQqVVNNTOu2rVbvU52WOnvuTX4Uig2kdr1zr5l34wPhvajRmAfNc8wuGUvjv9tVB+5rltpfHdk8psoJke6M4+cMly3MjAkfPMjL441z1TgcDUDHCmHR+axYXL8MzCMDThaR0LysWFyeJEChzc94RAciw8PYwMOwXH9tzSwgMPRpPjIXiaH4BAcgkNwCA7BITgEhwSH4BAcgkPb9Rvfx/kY/bXNBwAAAABJRU5ErkJggg==";

const escapeHtml = (v: unknown): string => String(v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const kgText = (kg: number): string => `${Math.round(kg * 100) / 100}kg`;
const shortDate = (d: string): string => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;
const WEEKDAYS = ["日", "月", "火", "水", "木", "金", "土"];
const weekdayOf = (d: string): string => WEEKDAYS[new Date(`${d}T00:00:00Z`).getUTCDay()]!;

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

export interface Data {
  today: string;
  hour: number;
  weekStart: string;
  /** Workouts split by muscle group (for volume, sets per group, advice). */
  split: StoredWorkout[];
  /** Workouts as the watch has them, by plan name (exercise names tidied). */
  named: StoredWorkout[];
  advice: ExerciseAdvice[];
  updates: PlanUpdate[];
  condition: Condition | null;
  recovery: ReturnType<typeof estimateRecovery>;
  progress: ReturnType<typeof groupProgress>;
  nextWeek: ReturnType<typeof buildNextWeekPlan>;
  body: BodyComp[];
  goals: Awaited<ReturnType<typeof loadGoals>>;
  holds: { exercise: string; until: string }[];
  /** Weekdays declared for the gym this week (0 = Sunday), or null. */
  gymDays: number[] | null;
}

function mondayOf(date: string): string {
  const day = new Date(`${date}T00:00:00Z`).getUTCDay();
  return shiftDate(date, -((day + 6) % 7));
}

export async function gather(kv: KvLike, now: Date, hooks: HomeHooks = {}): Promise<Data> {
  const jst = japanTime(now);
  const today = jst.date;
  // today's condition: use the saved one if it is fresh, else ask Garmin (never fails the page)
  let condition = await latestCondition(kv, today, shiftDate);
  const fresh = condition && condition.date === today && condition.savedAt && now.getTime() - new Date(condition.savedAt).getTime() < 3 * 3600 * 1000;
  if (!fresh && hooks.refreshCondition) {
    try {
      await hooks.refreshCondition(now);
      condition = await latestCondition(kv, today, shiftDate);
    } catch {
      // the saved one (or none) is shown
    }
  }
  const [raw, aliases, overrides, settings, targets, placement, planWeek, routine, goals, body] = await Promise.all([
    loadWorkouts(kv, shiftDate(today, -190)),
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
  const named = applyAliases(raw, aliases);
  const split = splitMixedWorkouts(named, overrides);
  const weekStart = mondayOf(today);
  const advice = adviseExercises(split.filter((w) => w.date >= shiftDate(today, -60)), settings, today);
  return {
    today,
    hour: jst.hour,
    weekStart,
    split,
    named,
    advice,
    updates: withAdvice(planUpdates(named.filter((w) => w.date >= shiftDate(today, -60))), advice),
    condition,
    recovery: estimateRecovery(split, today, jst.hour, EXPECTED_GROUPS, condition, overrides),
    progress: groupProgress(split.filter((w) => w.date >= weekStart), targets),
    nextWeek: buildNextWeekPlan(today, planWeek, routine, targets, placement, split),
    body: body.slice(-12),
    goals,
    gymDays: planWeek && planWeek.weekStart === weekStart ? planWeek.gymDays : null,
    holds: Object.entries(settings).filter(([, v]) => v.holdUntil && v.holdUntil >= today).map(([exercise, v]) => ({ exercise, until: v.holdUntil! })),
  };
}

const setsOf = (w: StoredWorkout): { reps: number; weightKg: number | null }[] =>
  w.exercises.flatMap((e) => e.sets.filter((s) => typeof s.reps === "number" && s.reps > 0).map((s) => ({ reps: s.reps as number, weightKg: s.weightKg })));
const volumeOf = (w: StoredWorkout): number => setsOf(w).reduce((n, s) => n + (typeof s.weightKg === "number" && s.weightKg > 0 ? s.weightKg * s.reps : 0), 0);
const setCount = (w: StoredWorkout): number => setsOf(w).length;

function workingKg(sets: { reps: number | null; weightKg: number | null }[]): number | null {
  const counts = new Map<number, number>();
  for (const s of sets) if (typeof s.reps === "number" && s.reps > 0 && typeof s.weightKg === "number" && s.weightKg > 0) counts.set(s.weightKg, (counts.get(s.weightKg) ?? 0) + 1);
  let best: number | null = null;
  let n = 0;
  for (const [kg, c] of counts) if (c > n || (c === n && best !== null && kg > best)) [best, n] = [kg, c];
  return best;
}

/** Estimated one-rep max of the best set (Epley), for a progress line that mixes weight and reps. */
function bestE1rm(sets: { reps: number | null; weightKg: number | null }[]): number | null {
  let best: number | null = null;
  for (const s of sets) {
    if (typeof s.reps !== "number" || s.reps <= 0 || typeof s.weightKg !== "number" || s.weightKg <= 0) continue;
    const v = s.weightKg * (1 + Math.min(s.reps, 30) / 30);
    if (best === null || v > best) best = v;
  }
  return best === null ? null : Math.round(best * 10) / 10;
}

// ---------------------------------------------------------------- charts (SVG)

function barChart(items: { label: string; value: number; hint?: string }[], unit = "", height = 130): string {
  const max = Math.max(1, ...items.map((i) => i.value));
  const w = 320;
  const pad = 22;
  const slot = w / items.length;
  const bw = Math.min(34, slot * 0.6);
  const bars = items
    .map((it, i) => {
      const h = it.value > 0 ? Math.max(3, Math.round(((height - pad - 14) * it.value) / max)) : 2;
      const x = Math.round(i * slot + (slot - bw) / 2);
      const y = height - pad - h;
      return `<rect x="${x}" y="${y}" width="${Math.round(bw)}" height="${h}" rx="4" fill="${it.value > 0 ? "var(--accent)" : "var(--bar)"}"/><text x="${Math.round(i * slot + slot / 2)}" y="${height - 6}" text-anchor="middle" font-size="10" fill="var(--sub)">${escapeHtml(it.label)}</text>${it.hint ? `<text x="${Math.round(i * slot + slot / 2)}" y="${y - 3}" text-anchor="middle" font-size="9" fill="var(--sub)">${escapeHtml(it.hint)}</text>` : ""}`;
    })
    .join("");
  return `<svg viewBox="0 0 ${w} ${height}" width="100%" role="img" aria-label="棒グラフ${unit}">${bars}</svg>`;
}

function lineChart(points: { label: string; value: number }[], unit: string, height = 150): string {
  if (points.length < 2) return `<div class="sub">グラフにするには、記録が2回以上必要です。</div>`;
  const w = 320;
  const padL = 34;
  const padB = 20;
  const min = Math.min(...points.map((p) => p.value));
  const max = Math.max(...points.map((p) => p.value));
  const span = max - min || 1;
  const xy = points.map((p, i) => [Math.round(padL + (i / (points.length - 1)) * (w - padL - 8)), Math.round(10 + (1 - (p.value - min) / span) * (height - padB - 20))] as const);
  const poly = xy.map(([x, y]) => `${x},${y}`).join(" ");
  const last = xy[xy.length - 1]!;
  const labelEvery = Math.max(1, Math.ceil(points.length / 5));
  const labels = points.map((p, i) => (i % labelEvery === 0 || i === points.length - 1 ? `<text x="${xy[i]![0]}" y="${height - 4}" text-anchor="middle" font-size="9" fill="var(--sub)">${escapeHtml(p.label)}</text>` : "")).join("");
  return `<svg viewBox="0 0 ${w} ${height}" width="100%" role="img" aria-label="推移${unit}"><text x="2" y="14" font-size="10" fill="var(--sub)">${Math.round(max * 10) / 10}</text><text x="2" y="${height - padB}" font-size="10" fill="var(--sub)">${Math.round(min * 10) / 10}</text><polyline points="${poly}" fill="none" stroke="var(--accent)" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round"/>${xy.map(([x, y]) => `<circle cx="${x}" cy="${y}" r="3" fill="var(--accent)"/>`).join("")}<circle cx="${last[0]}" cy="${last[1]}" r="5" fill="var(--accent)" stroke="var(--card)" stroke-width="2"/>${labels}</svg>`;
}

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

// ---------------------------------------------------------------- shared pieces

function adviceChip(a?: ExerciseAdvice): string {
  if (!a) return "";
  const cls = a.action === "increase" ? "up" : a.action === "add_reps" ? "gray" : "hold";
  const next = a.action === "increase" && a.nextWeightKg !== null ? ` ${kgText(a.nextWeightKg)}` : "";
  return `<span class="chip ${cls}">${escapeHtml(ACTION_LABEL[a.action])}${next}</span>`;
}

function updateCard(u: PlanUpdate): string {
  return `<div class="card warn"><b>プランを更新してください</b><div style="margin-top:4px"><b class="ink">${escapeHtml(u.exercise)}</b>　<span class="sub">${escapeHtml(u.plan)}</span></div><div>${kgText(u.planKg)} → <b class="ink">${kgText(u.newKg)}</b></div><div class="sub">${escapeHtml(u.reason)}</div></div>`;
}

function progressBars(d: Data): string {
  return d.progress
    .map((g) => `<div class="row"><span class="name">${escapeHtml(g.group)}</span><span class="bar"><i class="${g.percent >= 100 ? "done" : ""}" style="width:${Math.min(100, g.percent)}%"></i></span><span class="num">${g.setsSoFar}/${g.targetSets}</span></div>`)
    .join("");
}

const stateText = (s: string): string => (s === "ready" ? "回復" : s === "recovering" ? "回復中" : s === "fresh_work" ? "疲労あり" : "未実施");

function recoveryList(d: Data): string {
  return d.recovery
    .map((r) => {
      const cls = r.state === "ready" || r.state === "untrained" ? "done" : r.state === "recovering" ? "mid" : "low";
      return `<div class="row"><span class="name">${escapeHtml(r.group)}</span><span class="bar"><i class="${cls}" style="width:${r.percent}%"></i></span><span class="num">${r.state === "untrained" ? "－" : `${r.percent}%`}</span></div><div class="sub rsub">${r.lastDate ? `${shortDate(r.lastDate)}（${r.daysSince}日前）に${r.sets}セット相当・${stateText(r.state)}` : "直近10日は未実施"}</div>`;
    })
    .join("");
}

// ---------------------------------------------------------------- tabs

function conditionCard(c: Condition | null): string {
  if (!c) return `<div class="card sub">睡眠やBody Batteryのデータを、まだ取得できていません。</div>`;
  const cell = (label: string, value: string, sub = ""): string => `<div><span class="sub">${label}</span><b>${value}</b>${sub ? `<span class="sub">${sub}</span>` : ""}</div>`;
  const hrvJa = c.hrvStatus ? ({ BALANCED: "良好", UNBALANCED: "乱れ", LOW: "低い", POOR: "不良" } as Record<string, string>)[c.hrvStatus.toUpperCase()] ?? c.hrvStatus : "";
  return `<div class="big4">${cell("睡眠", c.sleepHours !== null ? `${c.sleepHours}<small>h</small>` : "－", c.sleepScore !== null ? `スコア${c.sleepScore}` : "")}${cell("Body Battery", c.bodyBatteryWake !== null ? `${c.bodyBatteryWake}` : c.bodyBatteryHigh !== null ? `${c.bodyBatteryHigh}` : "－", c.bodyBatteryWake !== null ? "起床時" : "最高")}${cell("HRV", c.hrv !== null ? `${c.hrv}<small>ms</small>` : "－", hrvJa)}${cell("安静時心拍", c.restingHr !== null ? `${c.restingHr}` : "－", "bpm")}</div><div class="sub" style="margin-top:4px">${shortDate(c.date)}のデータ</div>`;
}

function weekStrip(d: Data): string {
  const days = Array.from({ length: 7 }, (_, i) => shiftDate(d.weekStart, i));
  return `<div class="strip">${days
    .map((day) => {
      const trained = d.split.some((w) => w.date === day && setCount(w) > 0);
      return `<a href="/report/home?tab=log&date=${day}" class="sd${day === d.today ? " today" : ""}${trained ? " on" : ""}"><span>${weekdayOf(day)}</span><b>${Number(day.slice(8))}</b><i></i></a>`;
    })
    .join("")}</div>`;
}

const MINUTE_CHOICES = [30, 45, 60, 90];

/** Today's pick from the watch's own plans, for the time the person has. */
function suggestToday(d: Data, query: URLSearchParams): string {
  const asked = Number(query.get("min"));
  const minutes = MINUTE_CHOICES.includes(asked) ? asked : 60;
  const all = candidatePlans(d.named, d.recovery, d.progress, d.today);
  const gym = gymContext(d.named, d.today, d.gymDays);
  const pick = packForTime(all, minutes, gym);
  const picked = pick.picked;
  const seg = `<div class="seg">${MINUTE_CHOICES.map((m) => `<a class="${m === minutes ? "on" : ""}" href="/report/home?tab=home&min=${m}">${m}分</a>`).join("")}</div>`;
  if (!all.length) return `${seg}<div class="card sub">時計のプランの記録がまだありません。</div>`;
  const kgNow = (plan: string, exercise: string, kg: number | null): string => {
    const u = d.updates.find((x) => x.plan === plan && x.exercise === exercise);
    if (u) return `<span class="up-t">${kgText(u.newKg)}</span>`;
    return kg === null ? "" : kgText(kg);
  };
  const cards = picked
    .map(
      (c) =>
        `<div class="card"><div class="top" style="display:flex;justify-content:space-between"><b>${escapeHtml(c.plan)}</b><span class="sub">約${c.minutes}分・${c.sets}セット</span></div><div class="sub">回復${c.readiness}%・今週あと${c.remainingSets}セット・前回${c.daysSince}日前${c.gym ? "・ジム" : ""}</div>${c.exercises.map((e) => `<div class="sets">${escapeHtml(e.name)}　${e.sets}セット　${kgNow(c.plan, e.name, e.kg)}</div>`).join("")}</div>`,
    )
    .join("");
  const others = all.filter((c) => !picked.includes(c)).slice(0, 4);
  const rest = others.length ? `<h3>ほかのプラン</h3><div class="chips">${others.map((c) => `<span class="chip ${c.readiness >= READY_PERCENT ? "gray" : "hold"}">${escapeHtml(c.plan)} ${c.readiness >= READY_PERCENT ? `約${c.minutes}分` : `回復${c.readiness}%`}</span>`).join("")}</div>` : "";
  const none = picked.length ? "" : `<div class="card sub">${pick.minutes}分に収まる、回復済みのプランがありません。${gym.yesterday || gym.tomorrow ? "休養の日にできます。" : "時間を長くするか、回復を優先する日にできます。"}</div>`;
  const gymNote = pick.note ? `<div class="card warn"><b>${escapeHtml(pick.note)}</b>${pick.skippedForGym.length ? `<div class="sub">見送り：${pick.skippedForGym.map(escapeHtml).join("・")}</div>` : ""}</div>` : "";
  return `${seg}${gymNote}${cards}${none}${rest}<div class="sub" style="margin-top:6px">回復の目安・今週の残り・前回からの日数で並べています。緑の重量は、プランに入れる重量です。</div>`;
}

function tabHome(d: Data, query: URLSearchParams): string {
  return `${weekStrip(d)}
<h2>今日のコンディション</h2><div class="card">${conditionCard(d.condition)}</div>
<h2>今日のおすすめ</h2>${suggestToday(d, query)}
${d.updates.length ? `<a class="card warn linkcard" href="/report/home?tab=plan"><b>プランの更新が${d.updates.length}件あります</b><span class="sub">タップして、重量を確認</span></a>` : ""}
<h2>今週の部位別セット数</h2><div class="card">${progressBars(d)}</div>`;
}

function tabLog(d: Data, query: URLSearchParams): string {
  const date = query.get("date");
  const view = query.get("view") === "plan" ? "plan" : "date";
  const toggle = `<div class="seg"><a class="${view === "date" ? "on" : ""}" href="/report/home?tab=log">日付別</a><a class="${view === "plan" ? "on" : ""}" href="/report/home?tab=log&view=plan">プラン別</a></div>`;
  if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
    const day = d.named.filter((w) => w.date === date);
    const blocks = day
      .map(
        (w) =>
          `<h2>${escapeHtml(w.name)}${w.source === "manual" ? "（手入力）" : ""}</h2>${w.exercises
            .filter((e) => e.sets.some((s) => typeof s.reps === "number" && s.reps > 0))
            .map((e) => `<div class="ex solo"><div class="top"><span class="nm">${escapeHtml(e.exercise)}</span><span class="sub">${escapeHtml(groupOfExercise(e.exercise, e.category))}</span></div><div class="sets">${escapeHtml(describeSets(e.sets.filter((s) => typeof s.reps === "number" && s.reps > 0)))}</div></div>`)
            .join("")}`,
      )
      .join("");
    return `<a class="back" href="/report/home?tab=log">‹ 履歴に戻る</a><h1>${shortDate(date)}（${weekdayOf(date)}）</h1>${blocks || `<div class="card sub">この日の記録はありません。</div>`}`;
  }
  if (view === "plan") {
    const cards = groupByPlan(d.named)
      .slice(0, 12)
      .map(({ plan, sessions }, i) => {
        const latest = sessions[0]!;
        const before = sessions[1];
        const stale = d.updates.filter((u) => u.plan === plan);
        const rows = latest.exercises
          .filter((e) => e.sets.some((s) => typeof s.reps === "number" && s.reps > 0))
          .map((e) => {
            const history = sessions.map((w) => workingKg(w.exercises.find((x) => x.exercise === e.exercise)?.sets ?? [])).filter((v): v is number => v !== null).reverse().slice(-8);
            const prevKg = before ? workingKg(before.exercises.find((x) => x.exercise === e.exercise)?.sets ?? []) : null;
            const nowKg = workingKg(e.sets);
            const change = prevKg !== null && nowKg !== null && nowKg !== prevKg ? `${nowKg > prevKg ? "▲" : "▼"}${kgText(Math.abs(nowKg - prevKg))}` : prevKg !== null && nowKg !== null ? "＝" : "";
            return `<div class="ex"><div class="top"><span class="nm">${escapeHtml(e.exercise)}</span><span class="${change.startsWith("▲") ? "up-t" : change.startsWith("▼") ? "dn-t" : "sub"}">${escapeHtml(change)} ${spark(history)}</span></div><div class="sets">${escapeHtml(describeSets(e.sets.filter((s) => typeof s.reps === "number" && s.reps > 0)))}</div><div class="chips">${adviceChip(d.advice.find((a) => a.exercise === e.exercise))}${stale.some((u) => u.exercise === e.exercise) ? `<span class="chip hold">プラン更新</span>` : ""}</div></div>`;
          })
          .join("");
        return `<details${i === 0 ? " open" : ""}><summary>${escapeHtml(plan)}<span>${shortDate(latest.date)}${stale.length ? `・<b class="warn-t">更新${stale.length}</b>` : ""}</span></summary>${rows}</details>`;
      })
      .join("");
    return `${toggle}${cards || `<div class="card sub">記録がありません。</div>`}`;
  }
  const dates = [...new Set(d.split.filter((w) => setCount(w) > 0).map((w) => w.date))].sort().reverse().slice(0, 45);
  const list = dates
    .map((day) => {
      const ws = d.split.filter((w) => w.date === day);
      const sets = ws.reduce((n, w) => n + setCount(w), 0);
      const vol = ws.reduce((n, w) => n + volumeOf(w), 0);
      return `<a class="card linkcard" href="/report/home?tab=log&date=${day}"><div class="top"><b>${shortDate(day)}（${weekdayOf(day)}）</b><span class="sub">${sets}セット・${Math.round(vol).toLocaleString("ja-JP")}kg</span></div><div class="chips">${[...new Set(ws.map((w) => w.name))].map((n) => `<span class="chip gray">${escapeHtml(n)}</span>`).join("")}</div></a>`;
    })
    .join("");
  return `${toggle}${list || `<div class="card sub">記録がありません。</div>`}`;
}

type Range = "1w" | "1m" | "3m" | "6m";
const RANGES: { key: Range; label: string; days: number }[] = [
  { key: "1w", label: "1週間", days: 7 },
  { key: "1m", label: "1ヶ月", days: 30 },
  { key: "3m", label: "3ヶ月", days: 91 },
  { key: "6m", label: "6ヶ月", days: 182 },
];

function tabAnalysis(d: Data, query: URLSearchParams): string {
  const range = RANGES.find((r) => r.key === query.get("range")) ?? RANGES[0]!;
  const from = shiftDate(d.today, -(range.days - 1));
  const inRange = d.split.filter((w) => w.date >= from && w.date <= d.today);
  const tabs = `<div class="seg">${RANGES.map((r) => `<a class="${r.key === range.key ? "on" : ""}" href="/report/home?tab=analysis&range=${r.key}${query.get("ex") ? `&ex=${encodeURIComponent(query.get("ex")!)}` : ""}">${r.label}</a>`).join("")}</div>`;
  // volume bars: per day for a week, per week for longer
  let bars: { label: string; value: number }[];
  if (range.key === "1w") {
    bars = Array.from({ length: 7 }, (_, i) => shiftDate(from, i)).map((day) => ({ label: weekdayOf(day), value: inRange.filter((w) => w.date === day).reduce((n, w) => n + volumeOf(w), 0) }));
  } else {
    const weeks = Math.ceil(range.days / 7);
    const firstMonday = mondayOf(from);
    bars = Array.from({ length: weeks + 1 }, (_, i) => shiftDate(firstMonday, i * 7))
      .filter((start) => start <= d.today)
      .map((start) => ({ label: shortDate(start), value: inRange.filter((w) => w.date >= start && w.date < shiftDate(start, 7)).reduce((n, w) => n + volumeOf(w), 0) }));
  }
  const total = inRange.reduce((n, w) => n + volumeOf(w), 0);
  const trainedDays = new Set(inRange.filter((w) => setCount(w) > 0).map((w) => w.date)).size;
  const perUnit = range.key === "1w" ? Math.round(total / 7) : Math.round(total / Math.max(1, bars.length));
  // sets per muscle group
  const groups = EXPECTED_GROUPS.map((g) => ({ g, sets: inRange.filter((w) => w.name.includes(g) || (g === "脚" && w.name.includes("足"))).reduce((n, w) => n + setCount(w), 0) }));
  const maxSets = Math.max(1, ...groups.map((x) => x.sets));
  const perWeek = (sets: number): string => `週${Math.round((sets / (range.days / 7)) * 10) / 10}`;
  const groupRows = groups.map((x) => `<div class="row"><span class="name">${escapeHtml(x.g)}</span><span class="bar"><i style="width:${Math.round((x.sets / maxSets) * 100)}%"></i></span><span class="num">${x.sets}（${perWeek(x.sets)}）</span></div>`).join("");
  // exercise progress
  const counts = new Map<string, number>();
  for (const w of inRange) for (const e of w.exercises) if (e.sets.some((s) => typeof s.reps === "number" && s.reps > 0)) counts.set(e.exercise, (counts.get(e.exercise) ?? 0) + 1);
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([n]) => n);
  const picked = query.get("ex") && counts.has(query.get("ex")!) ? query.get("ex")! : top[0];
  let exercise = `<div class="card sub">この期間に記録された種目がありません。</div>`;
  if (picked) {
    const pts = inRange
      .filter((w) => w.exercises.some((e) => e.exercise === picked))
      .sort((a, b) => a.date.localeCompare(b.date))
      .map((w) => ({ date: w.date, e1: bestE1rm(w.exercises.find((e) => e.exercise === picked)!.sets), kg: workingKg(w.exercises.find((e) => e.exercise === picked)!.sets) }))
      .filter((p): p is { date: string; e1: number; kg: number | null } => p.e1 !== null);
    const chips = top.map((n) => `<a class="chip ${n === picked ? "up" : "gray"}" href="/report/home?tab=analysis&range=${range.key}&ex=${encodeURIComponent(n)}">${escapeHtml(n)}</a>`).join("");
    const first = pts[0];
    const last = pts[pts.length - 1];
    const gain = first && last && pts.length > 1 ? `${last.e1 >= first.e1 ? "▲" : "▼"}${Math.round(Math.abs(last.e1 - first.e1) * 10) / 10}kg` : "";
    exercise = `<div class="chips" style="margin-bottom:8px">${chips}</div><div class="card"><b>${escapeHtml(picked)}</b> <span class="${gain.startsWith("▲") ? "up-t" : "dn-t"}">${gain}</span><div class="sub">推定1RM（最も強い1セットから計算。重量と回数の両方の伸びが分かります）</div>${lineChart(pts.map((p) => ({ label: shortDate(p.date), value: p.e1 })), "kg")}${pts.length ? `<div class="sub">最新：${kgText(last!.e1)}${last!.kg ? `（${kgText(last.kg)}で実施）` : ""}</div>` : ""}</div>`;
  }
  return `${tabs}
<h2>総ボリューム（重量×回数）</h2><div class="card"><div class="sub">${range.key === "1w" ? "1日あたりの平均" : "1週あたりの平均"}</div><div class="bigno">${perUnit.toLocaleString("ja-JP")}<small>kg</small></div><div class="sub">${shortDate(from)}〜${shortDate(d.today)}・${trainedDays}日実施・合計${Math.round(total).toLocaleString("ja-JP")}kg</div>${barChart(bars, "（kg）")}</div>
<h2>部位別のセット数</h2><div class="card">${groupRows}</div>
<h2>種目の推移</h2>${exercise}
<h2>筋肉の回復の目安</h2><div class="card">${recoveryList(d)}<div class="sub" style="margin-top:8px">「何を、何セット行ったか」と「経過時間」から計算した<b>目安</b>です（補助的に使う筋肉は、少なめに数えています）。睡眠が6時間未満、Body Batteryが低い、HRVが乱れている日は、回復を遅めに見積もります。実際の回復には個人差があるので、感覚と合わせて使ってください。</div></div>`;
}

/** "12kg×12回×3 → 11kg×12回×3": consecutive sets with the same weight and reps are one block, as the plan on the watch has them. */
function blocksText(sets: { reps: number | null; weightKg: number | null }[]): string {
  const blocks: { kg: number | null; reps: number; n: number }[] = [];
  for (const s of sets) {
    if (typeof s.reps !== "number" || s.reps <= 0) continue;
    const last = blocks[blocks.length - 1];
    if (last && last.kg === s.weightKg && last.reps === s.reps) last.n += 1;
    else blocks.push({ kg: s.weightKg, reps: s.reps, n: 1 });
  }
  return blocks.map((x) => `${x.kg ? kgText(x.kg) : "自重"}×${x.reps}回×${x.n}`).join(" → ");
}

function restText(sets: { restSec: number | null }[]): string {
  const rests = sets.map((s) => s.restSec).filter((v): v is number => typeof v === "number" && v > 0 && v < 600);
  if (rests.length < 2) return "";
  const avg = Math.round(rests.reduce((a, b) => a + b, 0) / rests.length);
  return `休憩 平均${Math.floor(avg / 60)}:${String(avg % 60).padStart(2, "0")}`;
}

/** One watch plan as a work sheet: what the last workout did, and the weight to type into the plan next. */
function planSheet(d: Data, plan: string, sessions: StoredWorkout[], open: boolean): string {
  const latest = sessions[0]!;
  const rows = latest.exercises
    .filter((e) => e.sets.some((s) => typeof s.reps === "number" && s.reps > 0))
    .map((e) => {
      const update = d.updates.find((u) => u.plan === plan && u.exercise === e.exercise);
      const advice = d.advice.find((x) => x.exercise === e.exercise);
      const now = workingKg(e.sets);
      const hold = d.holds.some((h) => h.exercise === e.exercise);
      const target = update ? update.newKg : advice?.action === "increase" && advice.nextWeightKg !== null ? advice.nextWeightKg : now;
      const changed = target !== null && now !== null && target !== now;
      const first = e.sets.find((s) => typeof s.reps === "number" && s.reps > 0 && typeof s.weightKg === "number" && s.weightKg > 0)?.weightKg ?? null;
      const stale = !!update || (first !== null && target !== null && target !== first);
      const rest = restText(e.sets);
      return `<div class="ex"><div class="top"><span class="nm">${escapeHtml(e.exercise)}</span><span class="${changed ? "up-t" : "sub"}">${target !== null ? `プランへ <b>${kgText(target)}</b>` : ""}</span></div><div class="sets">前回：${escapeHtml(blocksText(e.sets))}${rest ? `　${rest}` : ""}</div><div class="chips">${adviceChip(advice)}${hold ? `<span class="chip hold">据え置き中</span>` : ""}${stale ? `<span class="chip hold">プラン更新</span>` : ""}</div>${update ? `<div class="sub">${escapeHtml(update.reason)}</div>` : ""}</div>`;
    })
    .join("");
  const n = d.updates.filter((u) => u.plan === plan).length;
  return `<details${open ? " open" : ""}><summary>${escapeHtml(plan)}<span>${shortDate(latest.date)}${n ? `・<b class="warn-t">更新${n}</b>` : ""}</span></summary>${rows}</details>`;
}

function tabPlan(d: Data): string {
  const groups = groupByPlan(d.named).slice(0, 14);
  const needing = new Set(d.updates.map((u) => u.plan));
  // plans that need new weights first, then by latest workout
  const ordered = [...groups.filter((g) => needing.has(g.plan)), ...groups.filter((g) => !needing.has(g.plan))];
  const sheets = ordered.map((g, i) => planSheet(d, g.plan, g.sessions, i < Math.max(1, needing.size) && needing.has(g.plan) || i === 0)).join("");
  const banner = d.updates.length
    ? `<div class="card warn"><b>プランの更新が${d.updates.length}件あります</b><div class="sub">下のプランを開いて、「プランへ ◯kg」の重量を、Garmin Connectのプランに入力してください。</div></div>`
    : `<div class="card"><span class="up-t">✔</span> 更新が必要なプランはありません。</div>`;
  return `${banner}
<h2>時計のプラン</h2><div class="card sub">時計のプランの中身は、Garminから直接は読めません。そのため、各プランは「直近の記録」から再現しています（休憩時間は、記録された平均です）。</div>${sheets || `<div class="card sub">記録がありません。</div>`}
<h2>今週の残り</h2><div class="card">${progressBars(d)}</div>
<div class="links" style="margin-top:12px"><a href="/report/targets">部位の目標</a><a href="/report/exercises">種目の設定</a><a href="/report/plan">いつもの予定</a><a href="/report/suggest">提案を見る</a></div>`;
}

function tabBody(d: Data): string {
  const latest = d.body[d.body.length - 1];
  const prev = d.body.length > 1 ? d.body[d.body.length - 2] : undefined;
  const delta = (a: number | null | undefined, b: number | null | undefined): string => (typeof a === "number" && typeof b === "number" && a !== b ? `<span class="${a > b ? "up-t" : "dn-t"}" style="font-size:12px">${a > b ? "▲" : "▼"}${Math.round(Math.abs(a - b) * 10) / 10}</span>` : "");
  const big = latest
    ? `<div class="big"><div><span class="sub">体重</span><b>${latest.weightKg}<small>kg</small></b>${delta(latest.weightKg, prev?.weightKg)}</div><div><span class="sub">体脂肪率</span><b>${latest.bodyFatPercent ?? "－"}<small>%</small></b>${delta(latest.bodyFatPercent, prev?.bodyFatPercent)}</div><div><span class="sub">筋肉量</span><b>${latest.muscleMassKg ?? "－"}<small>kg</small></b>${delta(latest.muscleMassKg, prev?.muscleMassKg)}</div></div><div class="sub" style="margin-top:6px">${latest.date}の測定（${escapeHtml(latest.device)}）</div>`
    : `<div class="card sub">高精度の体組成計の記録がありません。用紙の写真をTelegramのボットに送ると、ここに表示されます。</div>`;
  const series = (pick: (b: BodyComp) => number | null | undefined): { label: string; value: number }[] => d.body.map((b) => ({ label: shortDate(b.date), value: pick(b) as number })).filter((p) => typeof p.value === "number");
  const charts = d.body.length > 1 ? `<h2>体重</h2><div class="card">${lineChart(series((b) => b.weightKg), "kg")}</div><h2>体脂肪率</h2><div class="card">${lineChart(series((b) => b.bodyFatPercent), "%")}</div><h2>筋肉量</h2><div class="card">${lineChart(series((b) => b.muscleMassKg), "kg")}</div>` : "";
  const evaluation = latest ? `<h2>評価</h2><div class="card" style="white-space:pre-wrap">${escapeHtml(evaluateBodyComp(latest, prev ?? null))}</div>` : "";
  const goals = (["short", "mid", "long"] as const)
    .map((k) => {
      const g = d.goals[k];
      if (!g) return "";
      return `<div class="card"><span class="chip gray">${k === "short" ? "短期" : k === "mid" ? "中期" : "長期"}</span> <b>${escapeHtml(g.title)}</b><div class="sub">${shortDate(g.startDate)}〜${shortDate(g.endDate)}${g.targetWeightKg ? `・目標体重 ${g.targetWeightKg}kg` : ""}</div></div>`;
    })
    .join("");
  return `${big}${charts}${evaluation}<h2>目標</h2>${goals || `<div class="card sub">目標が未設定です。</div>`}<div class="links" style="margin-top:8px"><a href="/report/goals">目標を変える</a><a href="/report/suggest">提案を見る</a></div><div class="card sub" style="margin-top:12px">体組成計の用紙は、写真を撮って、Telegramのボットに送ってください（ファイルとして送ると、読み取りが正確です）。</div>`;
}

function tabSettings(): string {
  const group = (title: string, items: [string, string, string][]): string => `<h2>${title}</h2><div class="list">${items.map(([name, desc, href]) => `<a href="${href}"><b>${name}</b><span class="sub">${desc}</span></a>`).join("")}</div>`;
  return `${group("入力", [["ジム記録", "マシンの重量と回数を、手入力する", "/report/log"]])}
${group("トレーニングの設定", [
    ["部位の目標", "部位ごとの週のセット数と、回数", "/report/targets"],
    ["種目の設定", "レストポーズ、回数の幅、マシンの上限、重量の据え置き", "/report/exercises"],
    ["来週の予定", "忙しい時間帯、ジムの日、いつもの予定", "/report/plan"],
    ["目標", "長期・中期・短期の目標", "/report/goals"],
    ["提案", "AIの目標・セット数の提案を、採用する", "/report/suggest"],
  ])}
${group("送信と実行", [
    ["送信の設定", "朝のまとめ、日報、週報の曜日と時刻", "/report/settings"],
    ["実行", "同期、レポートの作成と送信", "/report/run"],
    ["Telegramの接続", "ボットの接続を、設定し直す", "/telegram/setup"],
    ["Garminのプランの診断", "時計のプランが読めるかの診断", "/report/diag"],
  ])}`;
}

// ---------------------------------------------------------------- page shell

const CSS = `
:root{--bg:#0b0f17;--card:#141b29;--ink:#f1f5f9;--sub:#8b98ad;--line:#232d42;--accent:#3b9eff;--ok:#34d399;--warn:#fbbf24;--bad:#f87171;--warnbg:#2a2110;--bar:#232d42}
*{box-sizing:border-box}html{color-scheme:dark}body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 system-ui,-apple-system,"Hiragino Sans",sans-serif;padding:max(10px,env(safe-area-inset-top)) 14px calc(84px + env(safe-area-inset-bottom))}
main{max-width:34rem;margin:0 auto}header{display:flex;justify-content:space-between;align-items:center;margin:4px 0 6px}header h1{font-size:22px;margin:0}
.gear{width:38px;height:38px;border-radius:50%;background:var(--card);border:1px solid var(--line);display:flex;align-items:center;justify-content:center;color:var(--ink);text-decoration:none;font-size:20px}
h1{font-size:20px;margin:6px 0 2px}h2{font-size:13px;margin:22px 0 8px;color:var(--sub);letter-spacing:.06em;font-weight:600}h3{font-size:15px;margin:16px 0 6px}
.sub{color:var(--sub);font-size:13px}.ink{color:var(--ink)}.card{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:14px;margin:8px 0}
.warn{background:var(--warnbg);border-color:#5b4513}.warn b:first-child{color:var(--warn)}.warn-t{color:var(--warn)}
.linkcard{display:block;color:inherit;text-decoration:none}.linkcard .top{display:flex;justify-content:space-between;gap:8px}
.row{display:flex;align-items:center;gap:10px;margin:8px 0}.row .name{width:3.6rem;font-weight:600}.row .num{min-width:4.6rem;text-align:right;font-size:13px;color:var(--sub);font-variant-numeric:tabular-nums}
.rsub{margin:-4px 0 6px 3.4rem;font-size:12px}
.bar{flex:1;height:12px;background:var(--bar);border-radius:6px;overflow:hidden}.bar i{display:block;height:100%;background:var(--accent);border-radius:6px}.bar i.done{background:var(--ok)}.bar i.mid{background:var(--warn)}.bar i.low{background:var(--bad)}
.chips{display:flex;flex-wrap:wrap;gap:6px;margin-top:6px}.chip{font-size:12px;padding:3px 10px;border-radius:999px;background:var(--bar);color:var(--ink);text-decoration:none}
.chip.up{background:var(--ok);color:#06281c;font-weight:600}.chip.hold{background:var(--warn);color:#111}.chip.gray{background:var(--bar);color:var(--sub)}
.up-t{color:var(--ok)}.dn-t{color:var(--warn)}svg.sp{vertical-align:middle}
details{margin:8px 0}summary{cursor:pointer;list-style:none;padding:13px 14px;background:var(--card);border:1px solid var(--line);border-radius:16px;font-weight:600;display:flex;justify-content:space-between;align-items:center}
summary::-webkit-details-marker{display:none}summary span{font-weight:400;font-size:13px;color:var(--sub)}
details[open] summary{border-bottom-left-radius:0;border-bottom-right-radius:0}
.ex{padding:11px 14px;background:var(--card);border:1px solid var(--line);border-top:none}.ex:last-child{border-radius:0 0 16px 16px}.ex.solo{border:1px solid var(--line);border-radius:14px;margin:8px 0}
.ex .top{display:flex;justify-content:space-between;gap:8px;align-items:baseline}.ex .nm{font-weight:600;font-size:15px}.ex .sets{font-size:13px;color:var(--sub);margin-top:2px}
.days{display:grid;grid-template-columns:repeat(auto-fill,minmax(7.6rem,1fr));gap:8px}.day{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:9px 11px;font-size:13px}.day b{font-size:14px}
.big{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;text-align:center}.big div{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:10px 4px}.big b{display:block;font-size:22px}
.big4{display:grid;grid-template-columns:repeat(4,1fr);gap:6px;text-align:center}.big4 div{display:flex;flex-direction:column}.big4 b{font-size:20px}.big4 small,.big b small{font-size:12px;font-weight:400;color:var(--sub)}
.bigno{font-size:34px;font-weight:700}.bigno small{font-size:16px;color:var(--sub);font-weight:400}
.links{display:grid;grid-template-columns:1fr 1fr;gap:8px}.links a{display:block;text-align:center;padding:13px 6px;background:var(--card);border:1px solid var(--line);border-radius:14px;color:var(--accent);text-decoration:none;font-weight:600}
.list a{display:flex;flex-direction:column;gap:2px;padding:13px 14px;background:var(--card);border:1px solid var(--line);border-top:none;color:var(--ink);text-decoration:none}.list a:first-child{border-top:1px solid var(--line);border-radius:16px 16px 0 0}.list a:last-child{border-radius:0 0 16px 16px}.list a:only-child{border-radius:16px}
.seg{display:flex;background:var(--card);border:1px solid var(--line);border-radius:12px;padding:3px;margin:8px 0}.seg a{flex:1;text-align:center;padding:8px 0;border-radius:9px;color:var(--sub);text-decoration:none;font-size:14px;font-weight:600}.seg a.on{background:var(--bar);color:var(--ink)}
.strip{display:grid;grid-template-columns:repeat(7,1fr);gap:4px;margin:8px 0}.sd{display:flex;flex-direction:column;align-items:center;gap:2px;text-decoration:none;color:var(--sub);font-size:12px;padding:6px 0;border-radius:12px}.sd b{font-size:15px;color:var(--ink);width:34px;height:34px;border-radius:50%;display:flex;align-items:center;justify-content:center}.sd.today b{background:var(--accent);color:#fff}.sd i{width:6px;height:6px;border-radius:50%;background:transparent}.sd.on i{background:var(--ok)}
.back{display:inline-block;color:var(--accent);text-decoration:none;margin:6px 0}
table.cmp{width:100%;border-collapse:collapse;background:var(--card);border:1px solid var(--line);border-radius:14px;overflow:hidden;font-size:13px}table.cmp th,table.cmp td{padding:8px 6px;border-bottom:1px solid var(--line);text-align:left}table.cmp th{color:var(--sub);font-weight:600}
nav.tabs{position:fixed;left:0;right:0;bottom:0;background:rgba(14,19,30,.94);backdrop-filter:blur(12px);border-top:1px solid var(--line);display:flex;justify-content:space-around;padding:6px 6px calc(6px + env(safe-area-inset-bottom))}
nav.tabs a{flex:1;display:flex;flex-direction:column;align-items:center;gap:1px;color:var(--sub);text-decoration:none;font-size:11px;padding:4px 0;border-radius:12px}nav.tabs a svg{width:24px;height:24px}nav.tabs a.on{color:var(--accent)}
input,button,select,textarea{font-size:16px;padding:.7rem;width:100%;margin:.3rem 0;border-radius:10px;border:1px solid var(--line);background:var(--card);color:var(--ink);font-family:inherit}button{background:var(--accent);color:#fff;border:none;font-weight:600}
pre{white-space:pre-wrap;background:var(--card);border:1px solid var(--line);padding:.8rem;border-radius:12px;font-size:13px;overflow-x:auto}
td,th{padding:.4rem .3rem;border-bottom:1px solid var(--line);text-align:left;font-size:14px}table{border-collapse:collapse;width:100%}
input.n{width:4.2rem;padding:.4rem}input.k{width:1.4rem;height:1.4rem;margin:0}fieldset{margin:1rem 0;border:1px solid var(--line);border-radius:12px}legend{font-weight:700;padding:0 .4rem}
label{display:block;font-size:14px;color:var(--sub);margin-top:.5rem}a{color:var(--accent)}
`;

const ICONS: Record<string, string> = {
  home: '<path d="M3 11l9-8 9 8v9a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z" fill="currentColor"/>',
  log: '<path d="M5 3h11l3 3v15H5z M8 9h8 M8 13h8 M8 17h5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',
  analysis: '<path d="M5 20V11 M12 20V4 M19 20v-6" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round"/>',
  plan: '<path d="M4 6h16v14H4z M4 10h16 M8 3v5 M16 3v5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',
  body: '<circle cx="12" cy="5" r="2.5" fill="currentColor"/><path d="M12 9v6 M7 11h10 M9 21l3-6 3 6" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>',
};

const TABS: { key: string; label: string }[] = [
  { key: "home", label: "ホーム" },
  { key: "log", label: "記録" },
  { key: "analysis", label: "分析" },
  { key: "plan", label: "プラン" },
  { key: "body", label: "体" },
];

export function renderTab(d: Data, query: URLSearchParams): { title: string; body: string; tab: string } {
  const tab = query.get("tab") ?? "home";
  switch (tab) {
    case "log":
      return { title: "記録", body: tabLog(d, query), tab };
    case "analysis":
      return { title: "分析", body: tabAnalysis(d, query), tab };
    case "plan":
      return { title: "プラン", body: tabPlan(d), tab };
    case "body":
      return { title: "体", body: tabBody(d), tab };
    case "settings":
      return { title: "設定", body: tabSettings(), tab };
    default:
      return { title: "ホーム", body: tabHome(d, query), tab: "home" };
  }
}

const HEAD = `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>健康管理</title>
<link rel="manifest" href="/report/home.webmanifest"><link rel="apple-touch-icon" href="/report/home-icon.png"><meta name="apple-mobile-web-app-capable" content="yes"><meta name="mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-title" content="健康管理"><meta name="apple-mobile-web-app-status-bar-style" content="black-translucent"><meta name="theme-color" content="#0b0f17"><style>${CSS}</style></head><body><main>`;

function shell(title: string, active: string, body: string, status = 200, cookie?: string, withNav = true): Response {
  const nav = withNav
    ? `<nav class="tabs">${TABS.map((t) => `<a href="/report/home?tab=${t.key}" class="${t.key === active ? "on" : ""}"><svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[t.key]}</svg>${t.label}</a>`).join("")}</nav>`
    : "";
  const header = withNav ? `<header><h1>${escapeHtml(title)}</h1><a class="gear" href="/report/home?tab=settings" aria-label="設定">⚙</a></header>` : "";
  const headers: Record<string, string> = {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; manifest-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  };
  if (cookie) headers["Set-Cookie"] = cookie;
  return new Response(`${HEAD}${header}${body}</main>${nav}</body></html>`, { status, headers });
}

const loginForm = (message = ""): string =>
  `<h1>健康管理</h1><div class="sub">管理パスワードを、一度だけ入力してください（30日間、この端末で開けます）。</div>${message ? `<p><b>${escapeHtml(message)}</b></p>` : ""}<form method="post" action="/report/home"><input type="password" name="password" autocomplete="current-password" placeholder="管理パスワード" required><button>開く</button></form>`;

/** The same app frame for the older pages (settings, goals, ...): dark theme, header and bottom tabs. */
export function appPage(title: string, body: string, status = 200, cookie?: string): Response {
  return shell(title, "settings", `<a class="back" href="/report/home?tab=settings">‹ 設定</a>${body}`, status, cookie);
}

/** Cookie value that keeps the person signed in for 30 days (shared by the app screen and the settings pages). */
export async function sessionCookie(password: string, now: Date): Promise<string> {
  return `${COOKIE}=${await makeSession(password, now)}; Max-Age=${MAX_AGE}; Path=/report; HttpOnly; Secure; SameSite=Strict`;
}

export const HOME_PATHS = ["/report/home", "/report/home.webmanifest", "/report/home-icon.png"];

/** The plans whose weight probably needs updating (for the Telegram notice). */
export async function currentPlanUpdates(kv: KvLike, now: Date): Promise<PlanUpdate[]> {
  const today = japanTime(now).date;
  const [raw, aliases, overrides, settings] = await Promise.all([loadWorkouts(kv, shiftDate(today, -60)), loadAliases(kv), loadGroupOverrides(kv), loadExerciseSettings(kv)]);
  const named = applyAliases(raw, aliases);
  return withAdvice(planUpdates(named), adviseExercises(splitMixedWorkouts(named, overrides), settings, today));
}

/** Handles the app screen, its manifest and its icon. */
export async function handleHome(request: Request, env: HomeEnv, kv: KvLike, now = new Date(), hooks: HomeHooks = {}): Promise<Response | null> {
  const url = new URL(request.url);
  const path = url.pathname;
  if (!HOME_PATHS.includes(path)) return null;
  if (path === "/report/home.webmanifest") {
    return new Response(
      JSON.stringify({ name: "健康管理", short_name: "健康管理", start_url: "/report/home", scope: "/report/", display: "standalone", background_color: "#0b0f17", theme_color: "#0b0f17", lang: "ja", icons: [{ src: "/report/home-icon.png", sizes: "180x180", type: "image/png", purpose: "any" }] }),
      { headers: { "Content-Type": "application/manifest+json", "Cache-Control": "public, max-age=86400" } },
    );
  }
  if (path === "/report/home-icon.png") {
    const bytes = Uint8Array.from(atob(ICON_BASE64), (c) => c.charCodeAt(0));
    return new Response(bytes, { headers: { "Content-Type": "image/png", "Cache-Control": "public, max-age=604800" } });
  }
  const password = env.MCP_ADMIN_PASSWORD;
  if (!password) return shell("未設定", "home", "<p>MCP_ADMIN_PASSWORD が、サーバーに見つかりません。</p>", 503, undefined, false);

  const render = async (cookie?: string): Promise<Response> => {
    const data = await gather(kv, now, hooks);
    const { title, body, tab } = renderTab(data, url.searchParams);
    return shell(title, tab, body, 200, cookie);
  };

  if (request.method === "POST") {
    const fails = Number((await kv.get(FAIL_KEY)) ?? "0");
    if (fails >= 5) return shell("しばらくお待ちください", "home", "<h1>しばらくお待ちください</h1><p>パスワードの誤りが続いたため、15分間ロックしました。</p>", 429, undefined, false);
    const form = await request.formData();
    if (!(await sameText(String(form.get("password") ?? ""), password))) {
      await kv.put(FAIL_KEY, String(fails + 1), { expirationTtl: 900 });
      return shell("健康管理", "home", loginForm("パスワードが違います。"), 401, undefined, false);
    }
    await kv.put(FAIL_KEY, "0", { expirationTtl: 60 });
    return render(await sessionCookie(password, now));
  }
  if (request.method !== "GET") return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, POST" } });
  if (!(await sessionValid(request.headers.get("Cookie"), password, now))) return shell("健康管理", "home", loginForm(), 200, undefined, false);
  return render();
}
// ---- END OF home.ts ----