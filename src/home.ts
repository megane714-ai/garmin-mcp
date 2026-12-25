/**
 * The app screen: a phone-friendly, dark, tabbed overview that can be added to the iPhone home screen (no app store needed).
 *
 *   ホーム  today's condition, the week at a glance, what to train today, plan updates
 *   記録    history by date or by Garmin plan
 *   分析    volume, sets per muscle group, weight progress of an exercise, muscle recovery (an estimate)
 *   ワークアウト  plans that need a new weight, next week's schedule
 *   体      body composition, goals
 *   設定    (the gear in the corner) links to every setting page
 *
 * Charts are plain SVG; there is no script. Each tab is its own address (?tab=...), so it works as a home-screen app.
 * Sign-in: the admin password once; then a signed cookie (30 days).
 */

import { SPLASH } from "./splash";
import { loadBodyComps, evaluateBodyComp, type BodyComp } from "./bodycomp";
import { japanTime } from "./report-settings";
import { appPage, COOKIE, escapeHtml, MAX_AGE, makeSession, sameText, sessionCookie, sessionValid, shell } from "./app-frame";

export { appPage, makeSession, sessionCookie, sessionValid };
import { askAi, type LlmEnv } from "./weekly-report";
import { dayView, describeDay, effectiveWeek, isDate, loadMonthsFor, loadRecurring, weekDigestOf, type CalMonth, type Recurring } from "./calendar";
import { buildBackup, lastAutoBackup, lastBackup, restoreBackup, sendBackupToTelegram, type BackupEnv, type TgFileCall } from "./backup";
import { calendarHtml, inputHtml, loadCalView, planCard, saveDayForm, saveMonthForm, saveRecurringForm, type CalView } from "./calendar-view";
import { addProposals, dismissPending, askCoach, DEFAULT_PLACE, decideProposal, describeProposal, briefIsStale, fetchWeather, generateBrief, loadBrief, loadChat, loadPlace, loadProposals, setPlaceByName, type ChatTurn, type CoachContext, type Place, type Proposal, type Weather } from "./coach";
import { deriveMid, loadMidState, longPace, longStartFor, midKey, midProgress, saveMidState, STATUS_LABEL, type LongPace, type MidProgress, type MidState } from "./midgoal";
import { weeklySessions } from "./auto-suggest";
import { levelName, pushPullBalance, strengthLevels, type GroupLevel, type PushPull } from "./strength-level";
import { evaluateBalance, loadFocus, MAX_FOCUS, saveFocus, type BalanceRow } from "./balance";
import { describeMissed, exerciseHistory, missedExercises, todayTarget, watchRepFloor, type MissedExercise } from "./history";
import { assessBodyGoal, loadPhase, loadReview, PHASE_HINT, PHASE_LABEL, saveReview, suggestPhase, type Assessment, type PhaseState } from "./goal-plan";
import { bodyBaseline, describeBaseline, loadHomeReadings, type Baseline, type HomeReading } from "./body-baseline";
import { applyAnswer, pendingQuestions, type Question } from "./questions";
import { isGymDayToday, isGymWorkout, candidatePlans, gymContext, packForTime, READY_PERCENT } from "./today-plan";
import { loadHiddenWorkouts, setWorkoutHidden, ackPlanUpdate, describePlanUpdate, groupByPlan, loadPlanAcks, planUpdates, planUpdateValue, visibleUpdates, withAdvice, type AckMode, type PlanAcks, type PlanUpdate } from "./plan-updates";
import { deloadCheck, describeRecord, detectRecords, restAnalysis, restText as restClock, type DeloadCheck, type PersonalRecord, type RestRow } from "./insights";
import { describePlateau, findPlateaus, type Plateau } from "./plateau";
import { baseNeedHours, estimateRecovery, latestCondition, loadCondition, type Condition } from "./recovery";
import { analyzeRecovery, factorsOf, type PersonalRecovery } from "./recovery-personal";
import {
  ACTION_LABEL,
  defaultRepRange,
  exerciseProfile,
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
  saveGoals,
  loadGroupOverrides,
  loadGroupPlacement,
  loadGroupTargets,
  loadPlanWeek,
  loadRoutine,
  loadWorkouts,
  nextWeekStart,
  shiftDate,
  splitMixedWorkouts,
  type ExerciseAdvice,
  type KvLike,
  type StoredWorkout,
  stripWarmups,
  warmupCount,
} from "./weekly-report";

export interface HomeEnv extends LlmEnv {
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_CHAT_ID?: string;
  MCP_ADMIN_PASSWORD?: string;
}

export interface HomeHooks {
  /** Reads today's sleep / Body Battery / HRV from Garmin and keeps them (called when the saved ones are older than a few hours). */
  refreshCondition?: (now: Date) => Promise<void>;
  /** Reads the home scale's recent weigh-ins and keeps them (called when the saved ones are older than a few hours). */
  refreshBody?: (now: Date) => Promise<void>;
  /** The AI call (tests replace it). */
  ai?: typeof askAi;
  /** The file upload to Telegram for the backup (tests replace it). */
  fileCall?: TgFileCall;
}

const jstDate = (d: Date): string => japanTime(d).date;
const FAIL_KEY = "home:fails";
const ICON_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAALQAAAC0CAIAAACyr5FlAAAC+0lEQVR42u3cu5HTUBSA4es7zh2ahAJwQEAHtEEZFEIZtEEHBBtAAZuwIRVAsAOzMFrttazXPef7I2bQeuyrz0fyQz6czpciDVUtgeAQHIJDcAgOwSE4BIfgEBwSHIJDcAgOwSE4BIfgEByCQ4JDcAgOwSE4BIfgEByCQ3BIcAgOwSE4BIfgEByCQ3AIDsEhwSE4BIfgEByCQ3AIDsEhOCQ49HLH2W/xzeev4xt8//DOunextnXle9+4jfawtnXle89HR2tb17/3fPSytk5IBYfgEByCQ3AIDsEhOASHik9lN+vXpy/P/dfh4/sM+2C3K3Dc56I83SAwkcYVcFiRc44/ffvxc66nV9SxMWGtTA7BITgEh+AQHIJDcEhwCA7BIThU0n6fo2S9dnKrj9NMDsEhOASH4BAcgkNwCA4JDsEhOFTSfvAW8xexd38ln8khOASH4BAcgkNwCA7BITgEhwSHOsBxeXVq3DLqj9S2P672tTI5VOJ/ZP/41Mn82+etK7DRpcLHjqZrbCLOOeSEVHAIDsEhwSE4BIfgEByKiOPaKxZjXuFYdnE16FxrWzd5DGR0sbZ1/cdARi9rezidL9ZdTkgFh+AY6eH+7uH+zt6FY0DG4L+VHQcZcEzkorw4OIDjahnQpMZh98NBT/Ejtbfu+PPrt7OD+HtrjzducnQsY97hkfMVcg18sFjuKZ7ER7RzjnEQ03bq4F9leIe+xj6gLH1+ENtHDX+qcePufHH7wD5q+Nel8w6PwVuL6qNmONWYvC8Ht3zORzwiC35NcLXFapHx352Zdgx6+le7orDQqVVNNTOu2rVbvU52WOnvuTX4Uig2kdr1zr5l34wPhvajRmAfNc8wuGUvjv9tVB+5rltpfHdk8psoJke6M4+cMly3MjAkfPMjL441z1TgcDUDHCmHR+axYXL8MzCMDThaR0LysWFyeJEChzc94RAciw8PYwMOwXH9tzSwgMPRpPjIXiaH4BAcgkNwCA7BITgEhwSH4BAcgkPb9Rvfx/kY/bXNBwAAAABJRU5ErkJggg==";

const kgText = (kg: number): string => `${Math.round(kg * 100) / 100}kg`;
const shortDate = (d: string): string => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;
const WEEKDAYS = ["日", "月", "火", "水", "木", "金", "土"];
const weekdayOf = (d: string): string => WEEKDAYS[new Date(`${d}T00:00:00Z`).getUTCDay()]!;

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
  /** Warm-up sets found at the start of each exercise in its latest session (they are left out of every figure). */
  warmupCounts: Record<string, number>;
  /** Notices the person dismissed (done on the watch) or switched off. */
  acks: PlanAcks;
  condition: Condition | null;
  recovery: ReturnType<typeof estimateRecovery>;
  /** Recovery times adjusted from the person's own records, per muscle group. */
  personalRecovery: PersonalRecovery[];
  progress: ReturnType<typeof groupProgress>;
  nextWeek: ReturnType<typeof buildNextWeekPlan>;
  body: BodyComp[];
  goals: Awaited<ReturnType<typeof loadGoals>>;
  holds: { exercise: string; until: string }[];
  /** Weekdays declared for the gym this week (0 = Sunday), or null. */
  gymDays: number[] | null;
  /** What the person's own plan says about the gym today / tomorrow: true, false, or null when no gym day is marked (the habit is used then). */
  gymToday?: boolean | null;
  gymTomorrow?: boolean | null;
  /** The month shown in the records tab (loaded only for that tab). */
  cal?: CalView | null;
  /** The plans of the week shown on the home screen (loaded only for that tab). */
  homeCal?: { months: Record<string, CalMonth>; routine: Record<string, ("am" | "pm" | "eve")[]>; recurring: Recurring[] };
  /** The day of the last backup file written (null = never). */
  backupLast?: string | null;
  /** Questions about exercises waiting for an answer (rest-pause, machine limit, end of a weight hold). */
  questions: Question[];
  /** The home scale's daily readings (weight, body fat) and the baseline worked out with the high-accuracy sheet. */
  homeReadings: HomeReading[];
  baseline: Baseline | null;
  /** The phase the coach chose (approved), and the code-made check of the long goal against the body now. */
  levels: GroupLevel[];
  mid: { state: MidState | null; progress: MidProgress | null };
  longPace: LongPace | null;
  pushPull: PushPull;
  hidden: string[];
  /** Names of the workouts suggested for now (so the list of the others leaves them out). */
  suggestedNow: string[];
  suggestedMinutes: number;
  focus: string[];
  balance: BalanceRow[];
  records: PersonalRecord[];
  deload: DeloadCheck;
  /** Exercises that stopped moving, the longest first, each with one next step. */
  plateaus: Plateau[];
  rest: RestRow[];
  phase: PhaseState | null;
  assessment: Assessment | null;
  coach: { brief: string | null; briefStale?: boolean; weather: Weather | null; pending: Proposal[]; chat: ChatTurn[]; place: Place };
}

function sundayOf(date: string): string {
  return shiftDate(date, -new Date(`${date}T00:00:00Z`).getUTCDay());
}

const WEATHER_KEY = "coach:weather";

async function cachedWeather(kv: KvLike, today: string): Promise<Weather | null> {
  try {
    const c = JSON.parse((await kv.get(WEATHER_KEY)) ?? "null") as { date: string; weather: Weather } | null;
    return c && c.date === today ? c.weather : null;
  } catch {
    return null;
  }
}

/** Today's weather for the saved place (kept for the day; refreshed when asked). */
export async function ensureWeather(kv: KvLike, today: string, refresh = false): Promise<Weather | null> {
  if (!refresh) {
    const cached = await cachedWeather(kv, today);
    if (cached) return cached;
  }
  const weather = await fetchWeather(await loadPlace(kv));
  if (weather) await kv.put(WEATHER_KEY, JSON.stringify({ date: today, weather }), { expirationTtl: 2 * 86400 });
  return weather;
}

/** Everything the coach is told, from the app's own data (the AI writes words only). */
export function coachContext(d: Data, weather: Weather | null): CoachContext {
  const gym = gymContext(d.named, d.today, d.gymDays, d.gymTomorrow ?? null);
  const pick = packForTime(candidatePlans(d.named, d.recovery, d.progress, d.today), 60, gym);
  const weekday = ["日", "月", "火", "水", "木", "金", "土"][new Date(`${d.today}T00:00:00Z`).getUTCDay()]!;
  const c = d.condition;
  return {
    date: d.today,
    weekday,
    condition: c ? { sleepHours: c.sleepHours, sleepScore: c.sleepScore, bodyBatteryWake: c.bodyBatteryWake, hrv: c.hrv, hrvStatus: c.hrvStatus, restingHr: c.restingHr, stress: c.stress, date: c.date } : null,
    recovery: d.recovery.map((r) => ({ group: r.group, percent: r.percent, state: r.state, daysSince: r.daysSince })),
    todayPick: { minutes: pick.minutes, note: pick.note, plans: pick.picked.map((p) => ({ plan: p.plan, minutes: p.minutes, groups: p.groups, readiness: p.readiness, remainingSets: p.remainingSets })) },
    gym,
    week: d.progress.map((g) => ({ group: g.group, done: g.setsSoFar, target: g.targetSets })),
    advice: d.advice.map((a) => ({ exercise: a.exercise, action: a.action, currentWeightKg: a.currentWeightKg, nextWeightKg: a.nextWeightKg, repRange: a.repRange, lastSets: a.lastSets })),
    planUpdates: d.updates.map((u) => describePlanUpdate(u)),
    body: d.baseline ? { weightKg: d.baseline.weightKg, bodyFatPercent: d.baseline.bodyFatPercent, muscleMassKg: d.baseline.muscleMassKg, note: describeBaseline(d.baseline) } : null,
    phase: d.phase ? PHASE_LABEL[d.phase.phase] : null,
    goalReview: d.assessment ? { verdict: d.assessment.verdict, lines: d.assessment.lines, alternative: d.assessment.alternative, endDateForSameTargets: d.assessment.endDateForSameTargets } : null,
    goals: (Object.values(d.goals ?? {}) as ({ title?: string } | null)[]).flatMap((g) => (g && g.title ? [g.title] : [])),
    weather,
  };
}

/** The person's own plan for the gym on a date: true/false when the week has gym days marked (or a memo naming the gym), else null. */
async function gymDeclared(kv: KvLike, date: string, planWeek: Awaited<ReturnType<typeof loadPlanWeek>>): Promise<boolean | null> {
  const w = await effectiveWeek(kv, sundayOf(date), planWeek);
  if (!w || !w.gymDays.length) return null;
  return w.gymDays.includes(new Date(`${date}T00:00:00Z`).getUTCDay());
}

/** A short fingerprint of today's plan (gym today / tomorrow, today's busy slots): when it changes, today's word from the coach is out of date. */
export async function planStamp(kv: KvLike, today: string): Promise<string> {
  const planWeek = await loadPlanWeek(kv);
  const w = await effectiveWeek(kv, sundayOf(today), planWeek);
  const busy = w?.busy[String(new Date(`${today}T00:00:00Z`).getUTCDay())] ?? [];
  return [await gymDeclared(kv, today, planWeek), await gymDeclared(kv, shiftDate(today, 1), planWeek), busy.join(",")].join("/");
}

/** Writes today's word (once a day unless forced). Returns the text, or null when the AI is not available. */
export async function ensureBrief(env: HomeEnv, kv: KvLike, now: Date, force = false, call?: typeof askAi): Promise<string | null> {
  const today = japanTime(now).date;
  if (!force) {
    const have = await loadBrief(kv, today);
    if (have) return have;
  }
  const d = await gather(kv, now);
  const weather = await ensureWeather(kv, today, force);
  return generateBrief(env, kv, coachContext(d, weather), call, await planStamp(kv, today));
}

export async function gather(kv: KvLike, now: Date, hooks: HomeHooks = {}): Promise<Data> {
  const jst = japanTime(now);
  const today = jst.date;
  // today's condition: use the saved one if it is fresh, else ask Garmin (never fails the page)
  let condition = await latestCondition(kv, today, shiftDate);
  const fresh = condition && condition.date === today && condition.savedAt && now.getTime() - new Date(condition.savedAt).getTime() < 3 * 3600 * 1000;
  // asking Garmin takes seconds: at most once in 30 minutes, even when it fails (so every page view does not wait for it)
  const triedAt = await kv.get("cond:tried");
  if (!fresh && hooks.refreshCondition && (!triedAt || now.getTime() - Date.parse(triedAt) > 30 * 60 * 1000)) {
    await kv.put("cond:tried", now.toISOString(), { expirationTtl: 3600 });
    try {
      await hooks.refreshCondition(now);
      condition = await latestCondition(kv, today, shiftDate);
    } catch {
      // the saved one (or none) is shown
    }
  }
  const acks = await loadPlanAcks(kv);
  const bodyStamp = await kv.get("body:home:at");
  if (hooks.refreshBody && (!bodyStamp || now.getTime() - Date.parse(bodyStamp) > 3 * 3600 * 1000)) {
    await kv.put("body:home:at", now.toISOString(), { expirationTtl: 86400 });
    try {
      await hooks.refreshBody(now);
    } catch {
      // the saved readings (or none) are shown
    }
  }
  const [raw, aliases, overrides, settings, targets, placement, planWeek, routine, goals, body, homeReadings] = await Promise.all([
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
    loadHomeReadings(kv),
  ]);
  const withWarmups = applyAliases(raw, aliases);
  const focus = await loadFocus(kv);
  const hidden = await loadHiddenWorkouts(kv);
  const named = stripWarmups(withWarmups, settings);
  const warmupCounts: Record<string, number> = {};
  for (const w of [...withWarmups].sort((a, b) => a.date.localeCompare(b.date))) for (const e of w.exercises) warmupCounts[e.exercise] = warmupCount(e.sets, settings[e.exercise]);
  const split = splitMixedWorkouts(named, overrides);
  const weekStart = sundayOf(today);
  const personalRecovery = analyzeRecovery(split, EXPECTED_GROUPS, overrides, today, settings);
  const advice = adviseExercises(split.filter((w) => w.date >= shiftDate(today, -60)), settings, today);
  const result: Data = {
    today,
    hour: jst.hour,
    weekStart,
    split,
    named,
    warmupCounts,
    advice,
    updates: visibleUpdates(withAdvice(planUpdates(named.filter((w) => w.date >= shiftDate(today, -60) && !hidden.includes(w.name))), advice), acks),
    acks,
    condition,
    personalRecovery,
    recovery: estimateRecovery(split, today, jst.hour, EXPECTED_GROUPS, condition, overrides, factorsOf(personalRecovery)),
    progress: groupProgress(split.filter((w) => w.date >= weekStart), targets),
    nextWeek: buildNextWeekPlan(today, await effectiveWeek(kv, nextWeekStart(today), planWeek), routine, targets, placement, split),
    body: body.slice(-12),
    goals,
    questions: await pendingQuestions(kv, today),
    homeReadings: homeReadings.slice(-60),
    baseline: bodyBaseline(body, homeReadings, today),
    mid: { state: null, progress: null },
    longPace: null,
    levels: strengthLevels(split, bodyBaseline(body, homeReadings, today)?.weightKg ?? null, today),
    pushPull: pushPullBalance(split, today),
    hidden,
    suggestedNow: [],
    suggestedMinutes: 60,
    focus,
    balance: evaluateBalance(split, targets, focus, today),
    records: detectRecords(split, today, 3),
    deload: deloadCheck(split, (await Promise.all([0, 1, 2, 3, 4].map((i) => loadCondition(kv, shiftDate(today, -i))))).filter((c): c is Condition => c !== null), today),
    plateaus: findPlateaus(split, advice, today, settings),
    rest: restAnalysis(split, today),
    phase: await loadPhase(kv),
    assessment: assessBodyGoal(bodyBaseline(body, homeReadings, today), goals.long, today),
    coach: {
      brief: await loadBrief(kv, today),
      briefStale: await briefIsStale(kv, today, condition, await planStamp(kv, today)),
      weather: await cachedWeather(kv, today),
      pending: (await loadProposals(kv)).filter((p) => p.status === "pending"),
      chat: (await loadChat(kv)).slice(-8),
      place: await loadPlace(kv),
    },
    gymDays: (await effectiveWeek(kv, weekStart, planWeek))?.gymDays ?? null,
    gymToday: await gymDeclared(kv, today, planWeek),
    gymTomorrow: await gymDeclared(kv, shiftDate(today, 1), planWeek),
    holds: Object.entries(settings).filter(([, v]) => v.holdUntil && v.holdUntil >= today).map(([exercise, v]) => ({ exercise, until: v.holdUntil! })),
  };
  // the middle goal: a checkpoint on the way to the long goal, made in code when there is none (or only the old text-only one), and judged on the real numbers
  try {
    const long = goals.long;
    if (result.baseline && long && typeof long.targetWeightKg === "number" && typeof long.targetBodyFatPercent === "number") {
      const start = await longStartFor(kv, long, result.baseline, today);
      result.longPace = longPace(start, result.baseline, long, today);
      let state = await loadMidState(kv);
      const mid = result.goals.mid;
      const numeric = !!mid && typeof mid.targetWeightKg === "number";
      const current = !!mid && mid.endDate >= today && (!!state && state.key === midKey(mid) ? true : numeric);
      if (!current) {
        const made = deriveMid(result.baseline, long, result.levels, today, weeklySessions(split, today), 12, result.longPace?.actualFatPerWeekKg ?? null);
        if (made) {
          await saveGoals(kv, { ...result.goals, mid: made.goal });
          await saveMidState(kv, made.state);
          result.goals = { ...result.goals, mid: made.goal };
          state = made.state;
        }
      }
      result.mid.state = state && result.goals.mid && state.key === midKey(result.goals.mid) ? state : null;
      if (result.mid.state) result.mid.progress = midProgress(result.mid.state, result.baseline, result.levels, today, weeklySessions(split, today));
    }
  } catch {
    // the goal cards are shown without the progress
  }
  // a new high-accuracy measurement: look at the goals again, once
  try {
    const review = await loadReview(kv);
    if (result.baseline && (review?.hqDate !== (result.baseline.hqDate ?? null) || review?.goalKey !== goalKeyOf(result))) {
      await reviewGoals(kv, result, now);
      result.coach.pending = (await loadProposals(kv)).filter((p) => p.status === "pending");
    }
  } catch {
    // the review is tried again on the next visit
  }
  return result;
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
  return `<div class="card warn"><b>ワークアウトを更新してください</b><div style="margin-top:4px"><b class="ink">${escapeHtml(u.exercise)}</b>　<span class="sub">${escapeHtml(u.plan)}</span></div><div>${kgText(u.planKg)} → <b class="ink">${kgText(u.newKg)}</b></div><div class="sub">${escapeHtml(u.reason)}</div></div>`;
}

function progressBars(d: Data): string {
  return d.progress
    .map((g) => `<div class="row"><span class="name">${escapeHtml(g.group)}</span><span class="bar"><i class="${g.percent >= 100 ? "done" : ""}" style="width:${Math.min(100, g.percent)}%"></i></span><span class="num">${g.setsSoFar}/${g.targetSets}</span></div>`)
    .join("");
}

const stateText = (s: string): string => (s === "ready" ? "回復" : s === "recovering" ? "回復中" : s === "fresh_work" ? "疲労あり" : "未実施");

function recoveryDonuts(d: Data): string {
  const R = 24;
  const C = 2 * Math.PI * R;
  return `<div style="display:grid;grid-template-columns:repeat(${Math.max(1, d.recovery.length)},1fr);gap:2px">${d.recovery
    .map((r) => {
      const color = r.state === "ready" || r.state === "untrained" ? "var(--ok)" : r.state === "recovering" ? "var(--warn)" : "var(--bad)";
      const pct = r.state === "untrained" ? 100 : Math.max(0, Math.min(100, r.percent));
      return `<div class="dn" style="gap:0;font-size:11px"><svg style="width:38px;height:38px" viewBox="0 0 60 60" role="img" aria-label="${escapeHtml(r.group)} ${r.state === "untrained" ? "未実施" : `${r.percent}%`}"><circle cx="30" cy="30" r="${R}" fill="none" stroke="var(--bar)" stroke-width="7"/><circle cx="30" cy="30" r="${R}" fill="none" stroke="${color}" stroke-width="7" stroke-linecap="round" stroke-dasharray="${Math.round((C * pct) / 100 * 10) / 10} ${Math.round(C * 10) / 10}" transform="rotate(-90 30 30)"${r.state === "untrained" ? ' opacity="0.35"' : ""}/><text x="30" y="34" text-anchor="middle" font-size="20" font-weight="700" fill="var(--ink)">${r.state === "untrained" ? "－" : r.percent}</text></svg><b style="font-size:11px">${escapeHtml(r.group)}</b></div>`;
    })
    .join("")}</div>`;
}

function levelCard(d: Data): string {
  if (!d.baseline) return `<div class="card sub">体重の記録が、まだありません。</div>`;
  if (!d.levels.length) return `<div class="card sub">基準のある種目（ダンベルベンチプレス、ラットプルダウン、シーテッドロー、ショルダープレス、サイドレイズ、カール、レッグプレスなど）の、直近8週間の記録が、まだありません。</div>`;
  const rows = d.levels
    .map((g) => {
      const ex = g.exercises
        .map((e) => e.unit === "reps" ? `<div class="sub">・${escapeHtml(e.exercise)}：最高${e.e1rmKg}回（体重のみ・${levelName(e.score)}）${e.targetE1rmKg !== null ? `<br>　最強の部位の水準に合わせるなら、${e.targetE1rmKg}回` : ""}</div>` : `<div class="sub">・${escapeHtml(e.exercise)}：推定1RM ${e.e1rmKg}kg（体重比${e.ratio}・${levelName(e.score)}）${e.targetE1rmKg !== null ? `<br>　最強の部位の水準に合わせるなら、1RM ${e.targetE1rmKg}kg相当（10回で約${e.targetTenRepKg}kg）` : ""}</div>`)
        .join("");
      return `<div class="ex"><div class="top"><span class="nm">${escapeHtml(g.group)}${g.behind ? ' <span class="chip hold">遅れ気味</span>' : g.gap === null ? ' <span class="chip up">最も強い</span>' : ""}</span><span class="sub">${levelName(g.score)}（${g.score}／5）</span></div><div class="bar"><i style="width:${Math.round((g.score / 5) * 100)}%"></i></div>${g.gap !== null ? `<div class="sub warn-t">最も強い部位より、${g.gap}段階低い</div>` : ""}${ex}</div>`;
    })
    .join("");
  return `<div class="card">${rows}<div class="sub" style="margin-top:8px">体重${d.baseline.weightKg}kgに対する、推定1RMの比で、公開されている基準（Strength Level）と比べた目安です。基準のある種目だけを判定しています（三頭筋・腹など、基準のない部位は出ません）。基準どうしの換算に数％の誤差があり、マシンやケーブルは、機種で負荷が変わります。数字は絶対ではなく、部位の間の差を見るためのものです。</div></div>`;
}

type Tilt = { label: string; chip: string; pushPct: number } | null;
function tiltOf(p: PushPull): Tilt {
  const total = p.pushSets + p.pullSets;
  if (total <= 0 || p.ratio === null) return null;
  const pushPct = Math.round((p.pushSets / total) * 100);
  if (p.ratio < 0.8) return { label: "押す寄り", chip: "hold", pushPct };
  if (p.ratio > 1.25) return { label: "引く寄り", chip: "gray", pushPct };
  return { label: "釣り合い", chip: "up", pushPct };
}

/** A bar split into push (left) and pull (right) with a mark at 50%, so the lean is seen at once. */
function tiltBar(p: PushPull, tilt: NonNullable<Tilt>, bare = false): string {
  const top = bare ? "" : `<div style="display:flex;justify-content:space-between;font-size:12px;color:var(--sub)"><span>押す ${p.pushSets}セット</span><span>引く ${p.pullSets}セット</span></div>`;
  const bottom = bare ? "" : `<div style="display:flex;justify-content:space-between;font-size:11px;color:var(--sub)"><span>胸・肩・三頭筋</span><span>背中・二頭筋</span></div>`;
  return `${top}<div style="position:relative;display:flex;height:12px;border-radius:6px;overflow:hidden;margin:3px 0"><i style="width:${tilt.pushPct}%;background:var(--accent)"></i><i style="flex:1;background:var(--ok)"></i><u style="position:absolute;left:50%;top:-2px;bottom:-2px;width:2px;background:var(--ink);opacity:.7"></u></div>${bottom}`;
}

function pushPullCard(d: Data): string {
  const p = d.pushPull;
  const tilt = tiltOf(p);
  if (!tilt) return `<div class="card sub">直近4週間の記録が、まだありません。</div>`;
  const max = Math.max(1, ...p.weekly.map((w) => w.sets));
  const bars = p.weekly.map((w) => `<div class="row"><span class="name">${escapeHtml(w.group)}</span><span class="bar"><i style="width:${Math.round((w.sets / max) * 100)}%"></i></span><span class="num">週${w.sets}</span></div>`).join("");
  return `<div class="card"><div style="margin-bottom:6px"><span class="chip ${tilt.chip}">${tilt.label}</span> <span class="sub">週平均・直近4週間（中央の線が、同じ量）</span></div>${tiltBar(p, tilt)}<div style="margin-top:10px">${bars}</div>${p.notes.map((n) => `<div class="sub" style="margin-top:6px">${escapeHtml(n)}</div>`).join("")}<div class="sub" style="margin-top:6px">引くほうが、押すのと同じか少し多いのが、肩や姿勢のために、よく使われる目安です（目安：引く÷押す 0.8〜1.25 を釣り合いとしています）。</div></div>`;
}

function balanceCard(d: Data): string {
  const rows = d.balance
    .map((r) => {
      const chips = `${r.focus ? ' <span class="chip up">強化中</span>' : ""}${r.lagging ? ' <span class="chip hold">遅れ気味</span>' : ""}`;
      const trend = r.trendPercent === null ? "伸び：比べられる記録なし" : `伸び：${r.trendPercent >= 0 ? "+" : ""}${r.trendPercent}%（${r.trendExercises}種目の中央値）`;
      return `<div class="ex"><div class="top"><span class="nm">${escapeHtml(r.group)}${chips}</span><span class="sub">週${r.weeklySets}／目標${r.targetSets}セット</span></div><div class="sub">${trend}</div>${r.reasons.map((x) => `<div class="sub warn-t">・${escapeHtml(x)}</div>`).join("")}</div>`;
    })
    .join("");
  const form = `<details class="mini"><summary>強化したい部位を選ぶ（0〜${MAX_FOCUS}個）</summary><form method="post" action="/report/home"><input type="hidden" name="action" value="balance-focus"><div style="display:flex;flex-wrap:wrap;gap:12px;margin:8px 0">${EXPECTED_GROUPS.map((g) => `<label class="c"><input type="checkbox" name="focus" value="${escapeHtml(g)}"${d.focus.includes(g) ? " checked" : ""}> ${escapeHtml(g)}</label>`).join("")}</div><div class="sub">選んだ部位は、遅れの基準が厳しくなります。選ばなくても、すべての部位を調べます。</div><button style="margin-top:8px">保存</button></form></details>`;
  return `<div class="card">${rows}<div class="sub" style="margin-top:8px">直近4週間の、週のセット数と、前の4週間との推定1RMの変化で比べています。種目ごとの重量は、機材が違うため、部位の間では比べません。</div>${form}</div>`;
}

function insightCards(d: Data): string {
  const rec = d.records.length ? `<div class="card"><span class="chip up">自己ベスト</span> <b>${d.records.length}種目で更新</b>${d.records.map((r) => `<div class="sub" style="margin-top:4px">${escapeHtml(describeRecord(r))}（${shortDate(r.date)}）</div>`).join("")}<div class="sub" style="margin-top:4px">推定1RMは、最も強い1セットから計算した目安です。</div></div>` : "";
  const del = d.deload.message ? `<div class="card warn"><b>軽い週の提案</b><div class="sub" style="margin-top:4px">${escapeHtml(d.deload.message)}</div></div>` : "";
  // one stalled exercise only (the longest); a lighter week comes first, so nothing is shown next to it. The others are marked on their own rows
  const p = d.deload.message ? undefined : d.plateaus[0];
  const plateau = p ? `<div class="card"><span class="chip hold">次の一手</span> <b class="ink">${escapeHtml(p.exercise)}</b><div class="sub" style="margin-top:4px">${escapeHtml(describePlateau(p))}</div></div>` : "";
  return rec + del + plateau;
}

/** A compact digest of the analysis tab for the home screen. */
function analysisSummary(d: Data): string {
  const lag: { group: string; reason: string }[] = d.balance.filter((r) => r.lagging).map((r) => ({ group: r.group, reason: r.reasons[0] ?? "" }));
  for (const g of d.levels) if (g.behind && !lag.some((x) => x.group === g.group)) lag.push({ group: g.group, reason: `強さの水準が、最も強い部位より${g.gap}段階低い` });
  const top2 = lag.slice(0, 2);
  const tilt = tiltOf(d.pushPull);
  const row = (label: string, body: string): string => `<div style="display:flex;gap:10px;align-items:baseline;margin:6px 0"><span class="sub" style="width:5.6em;flex:none;white-space:nowrap">${label}</span><div style="flex:1">${body}</div></div>`;
  const strong = d.levels.length ? d.levels[0]! : null;
  const weak = d.levels.find((g) => g.behind) ?? null;
  const levelRow = strong ? row("強さ", weak ? `<b>${escapeHtml(weak.group)}</b>が遅れ気味 <span class="sub">（${escapeHtml(strong.group)}より${weak.gap}段階低い）</span>` : `<span class="chip up">大きな差なし</span> <span class="sub">${d.levels.length > 1 ? "基準のある種目で比較" : "比較できる部位が1つだけ"}</span>`) : "";
  const volRow = row("週の量", top2.length ? `<b>${top2.map((r) => escapeHtml(r.group)).join("・")}</b>が遅れ気味 <span class="sub">${escapeHtml(top2[0]!.reason)}</span>` : `<span class="chip up">目標に届いています</span>`);
  const ppRow = tilt ? row("押す／引く", `<span class="chip ${tilt.chip}">${tilt.label}</span> <span class="sub">押す${d.pushPull.pushSets}：引く${d.pushPull.pullSets}セット</span>${tiltBar(d.pushPull, tilt, true)}`) : "";
  return `<a class="card linkcard" href="/report/home?tab=analysis" style="display:block"><div class="sub">分析の概要　›</div>${levelRow}${ppRow}${volRow}</a>`;
}

function restCard(d: Data): string {
  if (!d.rest.length) return `<div class="card sub">休憩時間の記録が、まだ足りません（各種目で、2セット以上の休憩が記録された日が必要です）。</div>`;
  const rows = d.rest
    .slice(0, 14)
    .map((r) => {
      const chip = r.flag === "long" ? ' <span class="chip hold">長め</span>' : r.flag === "short" ? ' <span class="chip gray">短め</span>' : "";
      const recent = Math.abs(r.recentSec - r.averageSec) >= 20 ? `<div class="sub">直近3回 ${restClock(r.recentSec)}</div>` : "";
      return `<tr><td>${escapeHtml(r.exercise)}${chip}${recent}</td><td style="white-space:nowrap;text-align:right">${restClock(r.averageSec)}</td><td style="white-space:nowrap;text-align:right" class="sub">${restClock(r.ideal[0])}〜${restClock(r.ideal[1])}</td></tr>`;
    })
    .join("");
  return `<div class="card"><table style="width:100%"><tr><th style="text-align:left">種目</th><th style="text-align:right;white-space:nowrap">平均</th><th style="text-align:right;white-space:nowrap">目安</th></tr>${rows}</table><div class="sub" style="margin-top:8px">セット間の休憩の平均（分:秒）です。直近60日の記録です。目安は、種目の種類に合わせた休憩です。多関節は2〜3分、単関節は1:30〜2:30、腹・ふくらはぎは1〜2分です（休憩が2分以上あるほうが、1分ほどより筋肥大に有利とされます）。目安の上端の1.25倍を超えると「長め」、下端の0.75倍を下回ると「短め」です。</div></div>`;
}

function recoveryList(d: Data): string {
  return d.recovery
    .map((r) => {
      const cls = r.state === "ready" || r.state === "untrained" ? "done" : r.state === "recovering" ? "mid" : "low";
      return `<div class="row"><span class="name">${escapeHtml(r.group)}</span><span class="bar"><i class="${cls}" style="width:${r.percent}%"></i></span><span class="num">${r.state === "untrained" ? "－" : `${r.percent}%`}</span></div><div class="sub rsub">${r.lastDate ? `${shortDate(r.lastDate)}（${r.daysSince}日前）に${r.sets}セット相当・${stateText(r.state)}` : "直近10日は未実施"}</div>`;
    })
    .join("");
}

/** The recovery time of each group: the standard, and the person's own when the records support an adjustment. */
function personalRecoveryCard(d: Data): string {
  const rows = d.personalRecovery
    .map((p) => {
      const sets = p.typicalSets || 8;
      const std = Math.round(baseNeedHours(p.group, sets));
      const mine = Math.round(std * p.factor);
      const state =
        p.status === "insufficient" ? `<span class="sub">データ不足（${p.pairs}組）</span>` : p.status === "adjusted" ? `<b>${mine}時間</b> <span class="sub">標準${std}時間・${p.pairs}組</span>` : `<span>標準どおり</span> <span class="sub">${std}時間・${p.pairs}組</span>`;
      return `<div class="wrow"><b>${escapeHtml(p.group)}</b><span>${state}${p.light ? ' <span class="warn-t">軽め？</span>' : ""}</span></div>`;
    })
    .join("");
  const lightNote = d.personalRecovery.some((p) => p.light) ? `<div class="sub" style="margin-top:6px"><b class="warn-t">軽め？</b>は、ほとんどの日で、セットごとの回数が落ちず、自己ベストも更新していない部位です。重量が軽く、筋肉への刺激が足りていない可能性があります（毎回、余裕を残して同じ回数で終えていないか、確認してください）。</div>` : "";
  const unconfirmed = [...new Set(d.personalRecovery.flatMap((p) => p.unconfirmed))];
  const unconfirmedNote = unconfirmed.length
    ? `<div class="card warn" style="margin-top:8px"><b>レストポーズの使用を、確認していない種目：${unconfirmed.length}件</b><div class="sub">${escapeHtml(unconfirmed.slice(0, 6).join("、"))}${unconfirmed.length > 6 ? `　ほか${unconfirmed.length - 6}件` : ""}。レストポーズは、回数の読み方が変わるため、確認するまで、回復の調整には使いません。ホームの「確認」（またはTelegramの質問）に、答えてください。</div></div>`
    : "";
  return `${unconfirmedNote}<div class="card">${rows}<div class="sub" style="margin-top:6px">同じ部位の前回と今回の、推定1RMの変化から、あなたの回復の速さを調べています。標準より早く回復している部位は、時間を短く、回復しきれていない部位は、長くします（最大±20%）。きつく取り組んだ日（セットごとに回数が落ちた日、自己ベストを更新した日）の記録だけを使い、軽い日は、判断に使いません。記録が増えるほど、確かになります。「組」は、比べられた記録の数です。</div>${lightNote}</div>`;
}

// ---------------------------------------------------------------- tabs

function conditionCard(c: Condition | null, cols = 4): string {
  if (!c) return `<div class="sub">睡眠やBody Batteryのデータを、まだ取得できていません。</div>`;
  const tone = (t: "ok" | "warn" | "bad" | ""): string => (t ? `;color:var(--${t})` : "");
  const cell = (label: string, value: string, sub = "", t: "ok" | "warn" | "bad" | "" = ""): string => `<div style="text-align:center;line-height:1.25"><span class="sub" style="font-size:11px;display:block">${label}</span><b style="font-size:17px${tone(t)}">${value}</b>${sub ? `<span class="sub" style="font-size:11px;display:block">${sub}</span>` : ""}</div>`;
  const level = (v: number | null, good: number, fair: number): "ok" | "warn" | "bad" | "" => (v === null ? "" : v >= good ? "ok" : v >= fair ? "warn" : "bad");
  const bb = c.bodyBatteryWake ?? c.bodyBatteryHigh;
  const hrvTone = ({ BALANCED: "ok", UNBALANCED: "warn", LOW: "bad", POOR: "bad" } as Record<string, "ok" | "warn" | "bad">)[(c.hrvStatus ?? "").toUpperCase()] ?? "";
  const hrvJa = c.hrvStatus ? ({ BALANCED: "良好", UNBALANCED: "乱れ", LOW: "低い", POOR: "不良" } as Record<string, string>)[c.hrvStatus.toUpperCase()] ?? c.hrvStatus : "";
  return `<div style="display:grid;grid-template-columns:repeat(${cols},1fr);gap:${cols === 2 ? "10px 4px" : "4px"}">${cell("睡眠", c.sleepHours !== null ? `${c.sleepHours}<small>h</small>` : "－", c.sleepScore !== null ? `スコア${c.sleepScore}` : "", level(c.sleepHours, 7, 6))}${cell("Body Battery", c.bodyBatteryWake !== null ? `${c.bodyBatteryWake}` : c.bodyBatteryHigh !== null ? `${c.bodyBatteryHigh}` : "－", c.bodyBatteryWake !== null ? "起床時" : "最高", level(bb, 70, 40))}${cell("HRV", c.hrv !== null ? `${c.hrv}<small>ms</small>` : "－", hrvJa, hrvTone)}${cell("安静時心拍", c.restingHr !== null ? `${c.restingHr}` : "－", "bpm")}</div><div class="sub" style="margin-top:2px;font-size:11px;text-align:right">${shortDate(c.date)}のデータ</div>`;
}

/** The seven days (Sunday first) of the week that holds `date`. */
export function sundayWeek(date: string): string[] {
  const start = shiftDate(date, -new Date(`${date}T00:00:00Z`).getUTCDay());
  return Array.from({ length: 7 }, (_, i) => shiftDate(start, i));
}

/** The day chosen on the home screen (?date=), today when none or not a date. */
function chosenDate(d: Data, query: URLSearchParams): string {
  const q = query.get("date");
  return isDate(q) ? q : d.today;
}

/** This week's number of training days against the weekly aim, as filled dots (the week shown on the strip). */
function weekCount(d: Data, days: string[]): string {
  const aim = Math.max(1, Math.min(7, d.mid.state?.sessionsPerWeek ?? d.goals.long?.sessionsPerWeek ?? 4));
  const done = days.filter((day) => d.split.some((w) => w.date === day && setCount(w) > 0)).length;
  const dots = Array.from({ length: Math.max(aim, done) }, (_, i) => `<i class="${i < done ? "f" : ""}"></i>`).join("");
  return `<div class="wc"><span>${shortDate(days[0]!)}〜${shortDate(days[6]!)}のトレーニング <b>${done}</b>/${aim}日${done >= aim ? "　達成！" : ""}</span><span class="dots">${dots}</span></div>`;
}

/** First day of the strip: yesterday by default (so the days ahead are shown), or ?from=. */
export function stripDays(today: string, from: string | null, sel: string = today): string[] {
  const dflt = shiftDate(today, -1);
  const start = isDate(from) ? from : sel < dflt ? sel : sel > shiftDate(dflt, 6) ? shiftDate(sel, -6) : dflt;
  return Array.from({ length: 7 }, (_, i) => shiftDate(start, i));
}

function weekStrip(d: Data, sel: string, fromQ: string | null): string {
  const days = stripDays(d.today, fromQ, sel);
  const fq = isDate(fromQ) ? `&from=${fromQ}` : "";
  const min = query_min(d);
  const cells = days
    .map((day) => {
      const trained = d.split.some((w) => w.date === day && setCount(w) > 0);
      return `<a href="/report/home?tab=home&date=${day}${fq}${min}" class="sd${day === d.today ? " today" : ""}${day === sel ? " sel" : ""}${trained ? " on" : ""}"><span>${weekdayOf(day)}</span><b>${Number(day.slice(8))}</b><i></i></a>`;
    })
    .join("");
  return `${weekCount(d, sundayWeek(sel))}<div class="strip">${cells}</div><div class="wk"><a href="/report/home?tab=home&date=${sel}&from=${shiftDate(days[0]!, -7)}${min}">‹ 前の週</a>${sel !== d.today || fq ? `<a href="/report/home?tab=home${min}">今日へ</a>` : "<span></span>"}<a href="/report/home?tab=home&date=${sel}&from=${shiftDate(days[0]!, 7)}${min}">次の週 ›</a></div>`;
}
const query_min = (d: Data): string => (d.suggestedMinutes && d.suggestedMinutes !== 60 ? `&min=${d.suggestedMinutes}` : "");

/** The rough training plan of a day (only for the days of next week, which the planner covers). */
/** Thursday to Saturday: next week's plans for a check, with the days that only have the usual week marked. */
function nextWeekCard(d: Data): string {
  const wd = new Date(`${d.today}T00:00:00Z`).getUTCDay();
  const hc = d.homeCal;
  if (!hc || ![4, 5, 6].includes(wd)) return "";
  const start = nextWeekStart(d.today);
  const rows = weekDigestOf(start, hc.months, hc.routine, hc.recurring);
  const open = rows.filter((r) => !r.confirmed).length;
  return `<details class="rec"><summary><span><b>来週の予定の確認</b> <span class="sub">${shortDate(start)}〜${shortDate(shiftDate(start, 6))}</span></span><span>${open ? `未確認${open}日` : "確認済み"}</span></summary><div class="card recbody">${rows.map((r) => `<div class="wrow"><b>${WEEKDAYS[r.weekday]} ${shortDate(r.date)}</b><span>${escapeHtml(r.text)}${r.confirmed ? "" : ` <span class="sub">（基本の予定のまま）</span>`}</span></div>`).join("")}<div class="sub" style="margin-top:6px">${open ? `${open}日は、基本の予定のままです。抜けている予定がないか、確認してください。` : "すべての日に、予定が入っています。"}</div><a class="linkcard" style="display:block;margin-top:8px;color:var(--accent);font-weight:600" href="/report/home?tab=log&view=input&month=${start.slice(0, 7)}#d-${start.slice(8)}">予定を入力・修正する ›</a></div></details>`;
}

/** After 30 days without a backup file (or never): a reminder at the bottom of the home screen. */
function backupNudge(d: Data): string {
  if (d.backupLast === undefined) return "";
  const days = d.backupLast ? Math.round((Date.parse(`${d.today}T00:00:00Z`) - Date.parse(`${d.backupLast}T00:00:00Z`)) / 86400000) : null;
  if (days !== null && days < 30) return "";
  return `<a class="card warn linkcard" href="/report/backup"><b>バックアップを書き出していません</b><span class="sub">${days === null ? "設定や記録を、ファイルに保存しておくと安心です。" : `最後の書き出しから${days}日たっています。`}（タップして開く）</span></a>`;
}

function plannedText(d: Data, date: string): string {
  const p = d.nextWeek.days.find((x) => x.date === date);
  return p ? `${p.kind === "gym" ? "ジム" : "家"}・${p.groups.map((g) => g.group).join("・")}` : "";
}

const MINUTE_CHOICES = [30, 45, 60, 90];

/** Today's pick from the watch's own plans, for the time the person has. */
/** The workouts that are not hidden (for the lists and the suggestions). */
const shownWorkouts = (d: Data): StoredWorkout[] => d.named.filter((w) => !d.hidden.includes(w.name));

/** The next step of a stalled exercise, shown on its row (nothing while a lighter week is suggested). */
function plateauLine(d: Data, exercise: string): string {
  const p = d.deload.message ? undefined : d.plateaus.find((x) => x.exercise === exercise);
  return p ? `<div class="sub warn-t">${escapeHtml(describePlateau(p))}</div>` : "";
}

/** Last record of each exercise of one workout, today's target, and what was left out last time (for the start of a workout). */
function recentBody(d: Data, plan: string, sessions: StoredWorkout[]): string {
  const latest = sessions[0];
  if (!latest) return "";
  const missed = missedExercises(sessions);
  const rows = latest.exercises
    .filter((e) => e.sets.some((s) => typeof s.reps === "number" && s.reps > 0))
    .map((e) => {
      const advice = d.advice.find((x) => x.exercise === e.exercise);
      const hist = exerciseHistory(sessions, e.exercise, 2);
      const target = todayTarget(hist[0], advice, advice?.repRange ?? defaultRepRange(e.exercise));
      return `<div class="ex"><div class="top"><span class="nm">${escapeHtml(e.exercise)}</span><span class="sub">${shortDate(latest.date)}</span></div><div class="sets">${escapeHtml(blocksText(e.sets))}</div>${target && !d.plateaus.some((p) => p.exercise === e.exercise && ["swap", "limit"].includes(p.step)) ? `<div class="sub"><b>今日の目標：</b>${escapeHtml(target.text)}</div>` : ""}${plateauLine(d, e.exercise)}${target?.warning ? `<div class="sub warn-t">${escapeHtml(target.warning)}</div>` : ""}</div>`;
    })
    .join("");
  const notes = missedBlock(missed);
  return `${notes}${rows}`;
}

/** The other workouts, with their last records folded: what to look at when starting. */
function otherWorkouts(d: Data, exclude: string[]): string {
  const ready = new Map(candidatePlans(shownWorkouts(d), d.recovery, d.progress, d.today).map((c) => [c.plan, c.readiness] as const));
  const groups = groupByPlan(shownWorkouts(d)).filter((g) => !exclude.includes(g.plan)).slice(0, 8);
  if (!groups.length) return "";
  const row = (g: (typeof groups)[number]): string =>
    `<details><summary>${escapeHtml(g.plan)}<span>${shortDate(g.sessions[0]!.date)}${ready.has(g.plan) ? `・回復${ready.get(g.plan)}%` : ""}${missedExercises(g.sessions).some((m) => m.kind === "none" && m.regular) ? '・<b class="warn-t">未実施あり</b>' : ""}</span></summary>${recentBody(d, g.plan, g.sessions)}</details>`;
  const isGym = (g: (typeof groups)[number]): boolean => isGymWorkout(g.sessions[0]!);
  const home = groups.filter((g) => !isGym(g));
  const gymG = groups.filter(isGym);
  return `${home.length ? `<h3>家のワークアウト：ほかの直近の実績</h3>${home.map(row).join("")}` : ""}${gymG.length ? `<h3>体育館のワークアウト（週1回ほど）</h3>${gymG.map(row).join("")}` : ""}`;
}

function suggestToday(d: Data, query: URLSearchParams): string {
  const asked = Number(query.get("min"));
  const minutes = MINUTE_CHOICES.includes(asked) ? asked : 60;
  const all = candidatePlans(shownWorkouts(d), d.recovery, d.progress, d.today);
  const gym = gymContext(d.named, d.today, d.gymDays, d.gymTomorrow ?? null);
  // Home and gym workouts are kept apart: the gym (about once a week) is recommended only on a gym day; otherwise only home workouts are packed into the time
  const gymDay = isGymDayToday(d.named, d.today, d.gymDays, d.gymToday ?? null);
  const gymPlans = all.filter((c) => c.gym);
  const homePlans = all.filter((c) => !c.gym);
  const gymPick = gymDay ? gymPlans.find((c) => c.readiness >= 50) ?? gymPlans[0] : undefined;
  const homePick = packForTime(homePlans, minutes, gym, minutes >= 90 ? 3 : 2);
  const pick = gymPick ? { ...homePick, picked: [gymPick], note: "今日はジムの日の見込みです。体育館のワークアウトが、おすすめです。" } : homePick;
  const picked = pick.picked;
  d.suggestedNow = picked.map((c) => c.plan);
  d.suggestedMinutes = minutes;
  const seg = `<div class="seg">${MINUTE_CHOICES.map((m) => `<a class="${m === minutes ? "on" : ""}" href="/report/home?tab=home&min=${m}">${m}分</a>`).join("")}</div>`;
  if (!all.length) return `${seg}<div class="card sub">時計のワークアウトの記録がまだありません。</div>`;
  const kgNow = (plan: string, exercise: string, kg: number | null): string => {
    const u = d.updates.find((x) => x.plan === plan && x.exercise === exercise);
    if (u) return `<span class="up-t">${kgText(u.newKg)}</span>`;
    return kg === null ? "" : kgText(kg);
  };
  const cards = picked
    .map(
      (c, i) =>
        `<details class="rec"><summary><span><span class="chip up">${c.gym ? "ジムの日のおすすめ" : `おすすめ${picked.length > 1 ? i + 1 : ""}`}</span> <b>${escapeHtml(c.plan)}</b></span><span>約${c.minutes}分・${c.sets}セット</span></summary><div class="card recbody"><div class="sub">回復${c.readiness}%・今週あと${c.remainingSets}セット・前回${c.daysSince}日前${c.gym ? "・ジム" : ""}</div>${c.exercises.map((e) => `<div class="sets">${escapeHtml(e.name)}　${e.sets}セット　${kgNow(c.plan, e.name, e.kg)}</div>`).join("")}<details class="mini"><summary>前回の実績と今日の目標</summary>${recentBody(d, c.plan, groupByPlan(shownWorkouts(d)).find((g) => g.plan === c.plan)?.sessions ?? [])}</details></div></details>`,
    )
    .join("");
  const rest = "";
  const none = picked.length ? "" : `<div class="card sub">${pick.minutes}分に収まる、回復済みの家のワークアウトがありません。${gym.yesterday || gym.tomorrow ? "休養の日にできます。" : "時間を長くするか、回復を優先する日にできます。"}</div>`;
  const gymNote = pick.note ? `<div class="card warn"><b>${escapeHtml(pick.note)}</b>${pick.skippedForGym.length ? `<div class="sub">見送り：${pick.skippedForGym.map(escapeHtml).join("・")}</div>` : ""}</div>` : "";
  return `${seg}${gymNote}${cards}${none}${rest}<div class="sub" style="margin-top:6px">回復の目安・今週の残り・前回からの日数で並べています。緑の重量は、ワークアウトに入れる重量です。</div>`;
}

function questionBlock(q: Question, back = "plan"): string {
  return `<div class="card warn"><div style="white-space:pre-wrap">${escapeHtml(q.text)}</div>${q.options
    .map((o) => `<form method="post" action="/report/home" style="margin:0"><input type="hidden" name="action" value="answer"><input type="hidden" name="ex" value="${escapeHtml(q.exercise)}"><input type="hidden" name="kind" value="${q.kind}"><input type="hidden" name="value" value="${escapeHtml(o.value)}"><input type="hidden" name="back" value="${back}"><button>${escapeHtml(o.label)}</button></form>`)
    .join("")}</div>`;
}

function questionCards(d: Data): string {
  if (!d.questions.length) return "";
  const cards = d.questions.slice(0, 6).map((q) => questionBlock(q, "home")).join("");
  const bulk = d.questions.filter((q) => q.kind === "rp" || q.kind === "wu").length >= 3 ? `<div class="card"><b>まとめて答える</b><div class="sub">レストポーズは「使っていない」、ウォームアップは「はい（本数は自動で見分ける）」で、一度に答えます。違う種目は、あとで種目の設定から直せます。</div>${postForm({ action: "answer-all" }, "まとめて答える")}</div>` : "";
  return `<h2>確認（${d.questions.length}件）</h2>${bulk}${cards}${d.questions.length > 6 ? `<div class="sub">ほか${d.questions.length - 6}件は、答えると表示されます。</div>` : ""}`;
}

const postForm = (fields: Record<string, string>, label: string, cls = ""): string =>
  `<form method="post" action="/report/home" style="margin:0">${Object.entries(fields).map(([k, v]) => `<input type="hidden" name="${k}" value="${escapeHtml(v)}">`).join("")}<button${cls ? ` class="${cls}"` : ""}>${escapeHtml(label)}</button></form>`;

function weatherText(w: Weather | null): string {
  return w ? `${escapeHtml(w.place)}　${escapeHtml(w.label)}　${w.minC}〜${w.maxC}℃${w.rainPercent !== null ? `　降水${w.rainPercent}%` : ""}` : "";
}

/** The coach's word of the day, as the right half of the condition row (the recommended workouts are above, written by the code). */
function coachCard(d: Data): string {
  const c = d.coach;
  const body = c.brief
    ? `<div style="line-height:1.5;font-size:13px;display:-webkit-box;-webkit-line-clamp:4;-webkit-box-orient:vertical;overflow:hidden${c.briefStale ? ";opacity:.55" : ""}">${escapeHtml(c.brief)}</div>${c.briefStale ? `<div class="warn-t" style="font-size:11px">データの更新前に書いた内容です。書き直します。</div>` : ""}`
    : `<div class="sub">今日の一言は、まだありません。朝の確認の時刻に作ります。</div>${postForm({ action: "coach-brief" }, "今すぐ作る")}`;
  return `<div class="card" style="margin:0;padding:10px"><div class="sub" style="font-size:11px">コーチから${c.weather ? `　${weatherText(c.weather)}` : ""}</div>${body}<a class="linkcard" href="/report/home?tab=coach" style="display:block;margin-top:6px;font-size:12px"><b>全文・相談 ›</b>${c.pending.length ? `<span class="warn-t">（承認待ち${c.pending.length}件）</span>` : ""}</a></div>`;
}

function proposalCard(p: Proposal): string {
  return `<div class="card warn"><b>${escapeHtml(describeProposal(p))}</b><div class="sub">${escapeHtml(p.reason)}</div><div style="display:flex;gap:8px">${postForm({ action: "coach-decide", id: p.id, decision: "yes" }, "承認して反映")}${postForm({ action: "coach-decide", id: p.id, decision: "no" }, "見送る", "ghost")}</div></div>`;
}

function tabCoach(d: Data, query: URLSearchParams): string {
  const c = d.coach;
  const msg = query.get("msg");
  const chat = c.chat.length
    ? c.chat.map((t) => `<div class="card" style="${t.role === "user" ? "margin-left:2rem" : "margin-right:1rem"}"><div class="sub">${t.role === "user" ? "旦那様" : "コーチ"}</div><div style="white-space:pre-wrap;line-height:1.7">${escapeHtml(t.text)}</div></div>`).join("")
    : `<div class="card sub">記録・体の状態・計画について、何でも聞いてください。例：「今日は胸と三頭、どこまでやるべき？」「肩の重量が伸びない。どうすればいい？」</div>`;
  return `${msg ? `<div class="card"><b>${escapeHtml(msg.slice(0, 200))}</b></div>` : ""}
${c.brief ? `<div class="card"><div class="sub">今日の一言${c.weather ? `　・　${weatherText(c.weather)}` : ""}</div><div style="line-height:1.7">${escapeHtml(c.brief)}</div></div>` : ""}
${c.pending.length ? `<h2>承認待ちの提案</h2>${c.pending.map(proposalCard).join("")}` : ""}
<h2>相談</h2>${chat}
<form method="post" action="/report/home"><input type="hidden" name="action" value="coach-ask"><textarea name="question" rows="3" maxlength="500" placeholder="聞きたいことを書く" required style="width:100%"></textarea><button>送る</button><div class="sub">返事まで、30秒〜1分ほどかかることがあります。</div></form>
<h2>天気の場所</h2><form method="post" action="/report/home"><input type="hidden" name="action" value="coach-place"><input name="place" value="${escapeHtml(c.place.name)}" placeholder="市区町村名（例：福岡）"><button class="ghost">場所を変える</button></form>
${postForm({ action: "coach-brief" }, "今日の一言を作り直す", "ghost")}`;
}

function tabHome(d: Data, query: URLSearchParams): string {
  const sug = suggestToday(d, query); // first: it decides the recommended workouts the coach card shows
  const sel = chosenDate(d, query);
  const strip = weekStrip(d, sel, query.get("from"));
  const hc = d.homeCal;
  const dayCard = hc
    ? planCard(dayView(hc.months[sel.slice(0, 7)] ?? {}, hc.routine, sel, hc.recurring), plannedText(d, sel), `<a class="sub" style="color:var(--accent)" href="/report/home?tab=log&view=cal&month=${sel.slice(0, 7)}&date=${sel}">予定を編集 ›</a>`)
    : "";
  const label = `${Number(sel.slice(5, 7))}月${Number(sel.slice(8))}日（${weekdayOf(sel)}）`;
  if (sel < d.today) {
    const work = dayWorkoutBlocks(d, sel);
    return `${strip}<h2>${label}</h2>${dayCard}${work || `<div class="card sub">この日のワークアウトの記録はありません。</div>`}`;
  }
  if (sel > d.today) {
    return `${strip}<h2>${label}</h2>${dayCard}<div class="card sub">おすすめのメニューは、その日の朝の回復の状態から決まります。予定を入れると、トレーニングは、予定のない時間帯に組まれます。</div>`;
  }
  return `${strip}
<h2>今日（${label}）</h2>${dayCard}
<h2>今日の調子</h2><div class="card" style="padding-top:8px;padding-bottom:8px"><div class="sub" style="font-size:11px;margin:0 0 2px">筋肉の回復（％・緑＝回復、黄＝回復中、赤＝疲労）</div>${recoveryDonuts(d)}</div>
<div class="cc"><div class="card ccl">${conditionCard(d.condition, 2)}</div>${coachCard(d)}</div>
<h2>今日のおすすめメニュー</h2>${sug}${nextWeekCard(d)}
${otherWorkouts(d, d.suggestedNow)}
${d.updates.length ? `<a class="card warn linkcard" href="/report/home?tab=plan"><b>ワークアウトの更新が${d.updates.length}件あります</b><span class="sub">タップして、重量を確認</span></a>` : ""}
${questionCards(d)}${insightCards(d)}${analysisSummary(d)}
<h2>今週の部位別セット数（${shortDate(d.weekStart)}〜${shortDate(shiftDate(d.weekStart, 6))}）</h2><div class="card">${progressBars(d)}</div>${backupNudge(d)}`;
}

/** The workouts done on one day, with their sets (for the chosen day of the calendar). */
function dayWorkoutBlocks(d: Data, date: string): string {
  return d.named
    .filter((w) => w.date === date)
    .map(
      (w) =>
        `<h3>${escapeHtml(w.name)}${w.source === "manual" ? "（手入力）" : ""}</h3>${w.exercises
          .filter((e) => e.sets.some((s) => typeof s.reps === "number" && s.reps > 0))
          .map((e) => `<div class="ex solo"><div class="top"><span class="nm">${escapeHtml(e.exercise)}</span><span class="sub">${escapeHtml(groupOfExercise(e.exercise, e.category))}</span></div><div class="sets">${escapeHtml(describeSets(e.sets.filter((s) => typeof s.reps === "number" && s.reps > 0)))}</div></div>`)
          .join("")}`,
    )
    .join("");
}

function tabLog(d: Data): string {
  const cv = d.cal;
  if (!cv) return "";
  const done = new Map<string, string[]>();
  for (const w of d.named) {
    if (!w.exercises.some((e) => e.sets.some((s) => typeof s.reps === "number" && s.reps > 0))) continue;
    const names = done.get(w.date) ?? [];
    if (!names.includes(w.name)) names.push(w.name);
    done.set(w.date, names);
  }
  if (cv.view === "input") return inputHtml(cv, { today: d.today });
  return calendarHtml(cv, {
    today: d.today,
    done,
    detail: (date) => dayWorkoutBlocks(d, date),
    planned: (date) => plannedText(d, date),
  });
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
    const firstSunday = sundayOf(from);
    bars = Array.from({ length: weeks + 1 }, (_, i) => shiftDate(firstSunday, i * 7))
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
    exercise = `<div class="chips" style="margin-bottom:8px">${chips}</div><div class="card"><b>${escapeHtml(picked)}</b> <span class="${gain.startsWith("▲") ? "up-t" : "dn-t"}">${gain}</span><div class="sub">推定1RM（最も強い1セットから計算。重量と回数の両方の伸びが分かります）</div>${lineChart(pts.map((p) => ({ label: shortDate(p.date), value: p.e1 })), "kg")}${pts.length ? `<div class="sub">最新：${kgText(last!.e1)}${last!.kg ? `（${kgText(last!.kg)}で実施）` : ""}</div>` : ""}</div>`;
  }
  return `${tabs}
<h2>部位のバランス</h2><h3>強さの水準（体重比）</h3>${levelCard(d)}<h3>伸びと量</h3>${balanceCard(d)}<h3>押す・引くの釣り合い</h3>${pushPullCard(d)}
<h2>総ボリューム（重量×回数）</h2><div class="card"><div class="sub">${range.key === "1w" ? "1日あたりの平均" : "1週あたりの平均"}</div><div class="bigno">${perUnit.toLocaleString("ja-JP")}<small>kg</small></div><div class="sub">${shortDate(from)}〜${shortDate(d.today)}・${trainedDays}日実施・合計${Math.round(total).toLocaleString("ja-JP")}kg</div>${barChart(bars, "（kg）")}</div>
<h2>部位別のセット数</h2><div class="card">${groupRows}</div>
<h2>種目の推移</h2>${exercise}
<h2>休憩時間</h2>${restCard(d)}
<h2>あなたの回復の時間</h2>${personalRecoveryCard(d)}
<h2>筋肉の回復の目安</h2><div class="card">${recoveryDonuts(d)}<div style="margin-top:12px">${recoveryList(d)}</div><div class="sub" style="margin-top:8px">「何を、何セット行ったか」と「経過時間」から計算した<b>目安</b>です（補助的に使う筋肉は、少なめに数えています）。睡眠が6時間未満、Body Batteryが低い、HRVが乱れている日は、回復を遅めに見積もります。実際の回復には個人差があるので、感覚と合わせて使ってください。</div></div>`;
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

/** "Last sessions and today's target" of one exercise (folded). */
function historyBlock(sessions: StoredWorkout[], exercise: string, advice: ExerciseAdvice | undefined): string {
  const hist = exerciseHistory(sessions, exercise, 3);
  if (!hist.length) return "";
  const target = todayTarget(hist[0], advice, advice?.repRange ?? defaultRepRange(exercise));
  const lines = hist.map((s) => `<div class="sub">${shortDate(s.date)}　${escapeHtml(blocksText(s.sets))}${s.e1rm !== null ? `（推定1RM ${s.e1rm}kg）` : ""}</div>`).join("");
  return `<details class="mini"><summary>前回の記録と今日の目標</summary>${target ? `<div><b>今日の目標：</b>${escapeHtml(target.text)}</div>${target.warning ? `<div class="sub warn-t">${escapeHtml(target.warning)}</div>` : ""}` : ""}${lines}</details>`;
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
      const range = advice?.repRange ?? defaultRepRange(e.exercise);
      const warmups = d.warmupCounts[e.exercise] ?? 0;
      const watch = `<div class="sub">時計の回数設定：<b>${watchRepFloor(advice, range, e.sets)}回以上</b>（全セット共通）${warmups ? "。ウォームアップだけ「規定回数」" : ""}</div>`;
      return `<div class="ex"><div class="top"><span class="nm">${escapeHtml(e.exercise)}</span><span class="${changed ? "up-t" : "sub"}">${target !== null ? `次回の重量 <b>${kgText(target)}</b>` : ""}</span></div><div class="sets">前回：${escapeHtml(blocksText(e.sets))}${rest ? `　${rest}` : ""}</div>${d.warmupCounts[e.exercise] ? `<div class="sub">ウォームアップ${d.warmupCounts[e.exercise]}セットは、除いています</div>` : ""}<div class="sub">${escapeHtml(exerciseProfile(e.exercise).label)}・${range[0]}〜${range[1]}回</div>${watch}${plateauLine(d, e.exercise)}${historyBlock(sessions, e.exercise, advice)}<div class="chips">${adviceChip(advice)}${hold ? `<span class="chip hold">据え置き中</span>` : ""}${stale ? `<span class="chip hold">ワークアウト更新</span>` : ""}</div>${update ? `<div class="sub">${escapeHtml(update.reason)}</div><div style="display:flex;gap:8px;flex-wrap:wrap">${postForm({ action: "plan-ack", mode: "done", plan, exercise: e.exercise, value: planUpdateValue(update) }, "ワークアウトを更新した")}${postForm({ action: "plan-ack", mode: "mute", plan, exercise: e.exercise }, "この種目は通知しない", "ghost")}</div>` : ""}${d.questions.filter((q) => q.exercise === e.exercise).map((q) => questionBlock(q)).join("")}<a class="sub" href="/report/exercises#subs" style="display:block">実際の種目名が違う場合は、こちら</a></div>`;
    })
    .join("");
  const n = d.updates.filter((u) => u.plan === plan).length;
  const planMute = `<div style="margin-top:8px;display:flex;gap:8px;flex-wrap:wrap">${postForm({ action: "plan-ack", mode: "mute-plan", plan }, "このワークアウトは今後、通知しない", "ghost")}${postForm({ action: "workout-hide", plan, mode: "hide" }, "このワークアウトを非表示にする", "ghost")}</div>`;
  return `<details${open ? " open" : ""}><summary>${escapeHtml(plan)}<span>${shortDate(latest.date)}${n ? `・<b class="warn-t">更新${n}</b>` : ""}</span></summary>${missedNote(sessions)}<div class="sub">「○回以上」の数字は、合格ラインです。そこで止めず、限界近くまで続けてください。</div>${rows}${planMute}</details>`;
}

function missedNote(sessions: StoredWorkout[]): string {
  return missedBlock(missedExercises(sessions));
}

/** What the last session left out: the usual ones first (do them next), then the ones done only now and then (for a day when there is time). */
function missedBlock(m: MissedExercise[]): string {
  const usual = m.filter((x) => x.regular);
  const rare = m.filter((x) => !x.regular);
  const a = usual.length ? `<div class="card warn"><b>前回やらなかった種目</b>${usual.map((x) => `<div class="sub">・${escapeHtml(describeMissed(x))}${x.kind === "none" ? "　→ 今回は、やるのがおすすめです" : ""}</div>`).join("")}</div>` : "";
  const b = rare.length ? `<div class="card"><b>最近、やっていない種目</b><div class="sub">ときどき行う種目です（直近6回のうち）。余裕のある日に、どうぞ。</div>${rare.map((x) => `<div class="sub">・${escapeHtml(describeMissed(x))}</div>`).join("")}</div>` : "";
  return a + b;
}

function hiddenList(d: Data): string {
  return d.hidden.length ? `<h2>非表示のワークアウト</h2>${d.hidden.map((n) => `<div class="card"><div>${escapeHtml(n)}</div>${postForm({ action: "workout-hide", plan: n, mode: "show" }, "再表示する", "ghost")}</div>`).join("")}` : "";
}

function mutedList(d: Data): string {
  const rows = [
    ...d.acks.mutedPlans.map((plan) => ({ label: `${plan}（ワークアウト全体）`, form: postForm({ action: "plan-ack", mode: "unmute-plan", plan }, "通知を再開", "ghost") })),
    ...d.acks.muted.map((k) => {
      const [plan, ...rest] = k.split("|");
      return { label: `${plan}／${rest.join("|")}`, form: postForm({ action: "plan-ack", mode: "unmute", plan: plan ?? "", exercise: rest.join("|") }, "通知を再開", "ghost") };
    }),
  ];
  return rows.length ? `<h2>通知を止めているもの</h2>${rows.map((r) => `<div class="card"><div>${escapeHtml(r.label)}</div>${r.form}</div>`).join("")}` : "";
}

function tabPlan(d: Data): string {
  const groups = groupByPlan(shownWorkouts(d)).slice(0, 14);
  const needing = new Set(d.updates.map((u) => u.plan));
  // plans that need new weights first, then by latest workout
  const ordered = [...groups.filter((g) => needing.has(g.plan)), ...groups.filter((g) => !needing.has(g.plan))];
  const sheets = ordered.map((g, i) => planSheet(d, g.plan, g.sessions, i < Math.max(1, needing.size) && needing.has(g.plan) || i === 0)).join("");
  const banner = d.updates.length
    ? `<div class="card warn"><b>ワークアウトの更新が${d.updates.length}件あります</b><div class="sub">下のワークアウトを開いて、「次回の重量 ◯kg」の重量を、Garmin Connectのワークアウトに入力してください。</div></div>`
    : `<div class="card"><span class="up-t">✔</span> 更新が必要なワークアウトはありません。</div>`;
  return `${banner}
<h2>時計のワークアウト</h2><div class="card sub">時計のワークアウトの中身は、Garminから直接は読めません。そのため、各ワークアウトは「直近の記録」から再現しています（休憩時間は、記録された平均です）。</div>${sheets || `<div class="card sub">記録がありません。</div>`}
<h2>今週の残り</h2><div class="card">${progressBars(d)}</div>${mutedList(d)}${hiddenList(d)}
<div class="links" style="margin-top:12px"><a href="/report/targets">部位の目標</a><a href="/report/exercises">種目の設定</a><a href="/report/plan">いつもの予定</a><a href="/report/suggest">提案を見る</a></div>`;
}

function nowCard(d: Data): string {
  const b = d.baseline;
  if (!b) return `<div class="card sub">体重の記録がまだありません。</div>`;
  const weights = d.homeReadings.map((r) => ({ label: shortDate(r.date), value: r.weightKg }));
  const fats = d.homeReadings.filter((r) => r.bodyFatPercent !== null).map((r) => ({ label: shortDate(r.date), value: Math.round(((r.bodyFatPercent as number) + (b.source === "adjusted" ? b.offsetPoints ?? 0 : 0)) * 10) / 10 }));
  return `<h2>いまの体（${shortDate(b.date)}）</h2><div class="big"><div><span class="sub">体重</span><b>${b.weightKg}<small>kg</small></b></div><div><span class="sub">体脂肪率${b.source === "adjusted" ? "（補正）" : ""}</span><b>${b.bodyFatPercent ?? "－"}<small>%</small></b></div><div><span class="sub">筋肉量${b.hqDate ? `（${shortDate(b.hqDate)}）` : ""}</span><b>${b.muscleMassKg ?? "－"}<small>kg</small></b></div></div>
<div class="sub" style="margin:6px 0">${escapeHtml(describeBaseline(b))}</div>${weights.length > 1 ? `<h2>体重（家庭用・日々）</h2><div class="card">${lineChart(weights, "kg")}</div>` : ""}${fats.length > 1 ? `<h2>体脂肪率（補正後）</h2><div class="card">${lineChart(fats, "%")}</div>` : ""}`;
}

/** Checks the long goal against the body now (code, no AI) and puts what should change in front of the person as proposals. */
const goalKeyOf = (d: Data): string => `${d.goals.long?.targetWeightKg ?? ""}|${d.goals.long?.targetBodyFatPercent ?? ""}|${d.goals.long?.endDate ?? ""}${d.longPace?.status === "behind" ? "|behind" : ""}`;

export async function reviewGoals(kv: KvLike, d: Data, now: Date): Promise<string> {
  const proposals: Proposal[] = [];
  const at = now.toISOString();
  const id = (n: number): string => `${now.getTime().toString(36)}g${n}`;
  const a = d.assessment;
  if (a && a.leanKeeping && d.goals.long) {
    proposals.push({ id: id(0), kind: "long_goal", kg: a.leanKeeping.weightKg, bodyFat: a.leanKeeping.bodyFatPercent, endDate: d.goals.long.endDate, reason: `いまの除脂肪量（${a.now.leanKg}kg）を減らさずに、体脂肪率${a.leanKeeping.bodyFatPercent}%にする目標です。`, status: "pending", createdAt: at });
  } else if (a && a.verdict !== "realistic" && a.alternative && d.goals.long) {
    proposals.push({ id: id(0), kind: "long_goal", kg: a.alternative.weightKg, bodyFat: a.alternative.bodyFatPercent, endDate: d.goals.long.endDate, reason: `いまの体（体重${a.now.weightKg}kg・体脂肪率${a.now.bodyFatPercent}%）から、同じ日付で、無理なく届く目安です。`, status: "pending", createdAt: at });
  }
  const lp = d.longPace;
  if (lp && lp.status === "behind" && lp.proposedEnd && d.goals.long && lp.proposedEnd > d.goals.long.endDate && !proposals.some((p) => p.kind === "long_goal") && typeof d.goals.long.targetWeightKg === "number" && typeof d.goals.long.targetBodyFatPercent === "number") {
    proposals.push({ id: id(2), kind: "long_goal", kg: d.goals.long.targetWeightKg, bodyFat: d.goals.long.targetBodyFatPercent, endDate: lp.proposedEnd, reason: `実際の脂肪の減り方（週${lp.actualFatPerWeekKg}kg）だと、いまの期限には届きません。同じ目標で、期限を届く日に延ばします。`, status: "pending", createdAt: at });
  }
  await dismissPending(kv, ["phase", "long_goal"]);
  const s = suggestPhase(d.baseline, d.goals.long?.targetBodyFatPercent);
  if (s && s.phase !== d.phase?.phase) proposals.push({ id: id(1), kind: "phase", phase: s.phase, reason: s.reason, status: "pending", createdAt: at });
  if (proposals.length) await addProposals(kv, proposals);
  await saveReview(kv, { date: d.today, lines: a?.lines ?? [], verdict: a?.verdict ?? null, hqDate: d.baseline?.hqDate ?? null, goalKey: goalKeyOf(d) });
  if (!d.baseline) return "体の記録がまだ足りないため、見直せませんでした。";
  if (!d.goals.long?.targetWeightKg || !d.goals.long?.targetBodyFatPercent) return proposals.length ? "見直しました。承認待ちの提案があります。" : "長期目標に、体重と体脂肪率が入っていないため、数値の判定はできませんでした。";
  return proposals.length ? "見直しました。承認待ちの提案があります。" : "見直しました。いまの目標のままで問題ありません。";
}

const GOAL_KINDS = ["phase", "long_goal", "mid_goal"];

const STATUS_CHIP: Record<string, string> = { early: "gray", ok: "up", watch: "hold", behind: "hold" };

function goalsNow(d: Data): string {
  const row = (k: "long" | "mid" | "short"): string => {
    const g = d.goals[k];
    const label = k === "short" ? "短期" : k === "mid" ? "中期" : "長期";
    if (!g) return k === "mid" ? `<div style="margin:6px 0"><span class="chip gray">${label}</span> <span class="sub">未設定（長期目標に体重と体脂肪率を入れると、自動で作ります）</span></div>` : "";
    const meta = `<div class="sub">${shortDate(g.startDate)}〜${shortDate(g.endDate)}${g.targetWeightKg ? `・目標体重 ${g.targetWeightKg}kg` : ""}</div>`;
    let extra = "";
    if (k === "mid" && d.mid.progress) {
      const p = d.mid.progress;
      extra = `<div style="margin-top:4px"><span class="chip ${STATUS_CHIP[p.status]}">${STATUS_LABEL[p.status]}</span> <span class="sub">${p.weeksElapsed}週目／${p.weeksTotal}週</span></div>${p.lines.map((l) => `<div class="sub" style="margin-top:3px">${escapeHtml(l)}</div>`).join("")}`;
    } else if (k === "mid" && g.details) extra = g.details.split("\n").map((l) => `<div class="sub" style="margin-top:3px">${escapeHtml(l)}</div>`).join("");
    if (k === "long" && d.longPace) extra = `<div style="margin-top:4px"><span class="chip ${STATUS_CHIP[d.longPace.status]}">${STATUS_LABEL[d.longPace.status]}</span></div>${d.longPace.lines.map((l) => `<div class="sub" style="margin-top:3px">${escapeHtml(l)}</div>`).join("")}`;
    return `<div style="margin:8px 0"><span class="chip gray">${label}</span> <b>${escapeHtml(g.title)}</b>${meta}${extra}</div>`;
  };
  const rows = (["long", "mid", "short"] as const).map(row).join("");
  return `<div class="card">${rows || '<div class="sub">目標が未設定です。</div>'}<div class="sub" style="margin-top:6px"><a href="/report/goals" style="color:inherit;text-decoration:underline">目標を直接変える</a></div></div>`;
}

function goalReviewCard(d: Data, msg = ""): string {
  const pending = d.coach.pending.filter((p) => GOAL_KINDS.includes(p.kind));
  const phase = d.phase ? `<div><span class="chip gray">時期</span> <b>${PHASE_LABEL[d.phase.phase]}</b><div class="sub">${escapeHtml(PHASE_HINT[d.phase.phase])}</div></div>` : `<div class="sub">時期は、まだ決まっていません（下の「いま見直す」で、コーチが提案します）。</div>`;
  const verdict = d.assessment ? { realistic: "現実的", challenging: "挑戦的", unrealistic: "厳しい" }[d.assessment.verdict] : null;
  const lines = d.assessment ? `<div style="margin-top:8px"><b>目標の妥当性（体がこのペースで届くか）：${verdict}</b>${d.assessment.lines.map((l) => `<div class="sub" style="margin-top:4px">${escapeHtml(l)}</div>`).join("")}</div>` : `<div class="sub" style="margin-top:8px">長期目標に体重と体脂肪率があり、体の記録があると、ここに数値の判定が出ます。</div>`;
  const cards = pending.map((p) => `<div class="card warn"><b>${escapeHtml(describeProposal(p))}</b><div class="sub">${escapeHtml(p.reason)}</div><div style="display:flex;gap:8px">${postForm({ action: "coach-decide", id: p.id, decision: "yes", from: "body" }, "承認して反映")}${postForm({ action: "coach-decide", id: p.id, decision: "no", from: "body" }, "見送る", "ghost")}</div></div>`).join("");
    const form = `<div class="card" style="margin-top:8px"><b>中期目標</b><div class="sub">長期目標への通過点（12週間）を、いまの体から自動で作ります。終わると、次の12週間を自動で作ります。ボタンは、今日から作り直したいときだけ使います。</div><div style="margin-top:8px">${postForm({ action: "mid-rebuild" }, "今日から12週間で、作り直す")}</div>
<details style="margin-top:8px"><summary class="sub">コーチ（AI）に、要望つきで相談する</summary><form method="post" action="/report/home" style="margin-top:8px"><input type="hidden" name="action" value="goal-consult">
<div class="sub">期間</div><select name="weeks"><option value="8">8週間</option><option value="10">10週間</option><option value="12" selected>12週間</option></select>
<div class="sub" style="margin-top:6px">週のトレーニング回数</div><select name="sessions">${[3, 4, 5, 6].map((n) => `<option value="${n}"${n === 4 ? " selected" : ""}>週${n}回</option>`).join("")}</select>
<div class="sub" style="margin-top:6px">ほかの要望（なくても構いません）</div><input name="note" maxlength="150" placeholder="例：肩の丸みを出したい">
<button style="margin-top:8px">この条件で作る</button></form></details></div>`;
  return `<h2 id="goals">目標</h2>${msg}${goalsNow(d)}<div class="card" style="margin-top:8px">${phase}${lines}<div style="margin-top:8px">${postForm({ action: "goal-review" }, "いま見直す")}</div></div>${cards}${form}`;
}

function tabBody(d: Data, query?: URLSearchParams): string {
  const msg = query?.get("msg");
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
  return `${nowCard(d)}${goalReviewCard(d, msg ? `<div class="card"><b>${escapeHtml(msg.slice(0, 300))}</b></div>` : "")}<h2>高精度の測定${latest ? `（${shortDate(latest.date)}）` : ""}</h2>${big}${charts}${evaluation}<div class="links" style="margin-top:8px"><a href="/report/suggest">提案を見る</a></div><div class="card sub" style="margin-top:12px">体組成計の用紙は、写真を撮って、Telegramのボットに送ってください（ファイルとして送ると、読み取りが正確です）。</div>`;
}

function tabSettings(): string {
  const group = (title: string, items: [string, string, string][]): string => `<h2>${title}</h2><div class="list">${items.map(([name, desc, href]) => `<a href="${href}"><b>${name}</b><span class="sub">${desc}</span></a>`).join("")}</div>`;
  return `${group("入力", [["ジム記録", "マシンの重量と回数を、手入力する", "/report/log"]])}
${group("トレーニングの設定", [
    ["部位の目標", "部位ごとの週のセット数と、回数", "/report/targets"],
    ["種目の設定", "レストポーズ、回数の幅、マシンの上限、重量の据え置き", "/report/exercises"],
    ["種目名の対応", "時計の種目名と、実際にやった種目が違うとき（似た種目で登録している場合）", "/report/exercises#subs"],
    ["基本の予定", "曜日ごとの、いつもの忙しい時間帯（日々の予定は、記録・予定タブで）", "/report/plan"],
    ["目標", "長期・中期・短期の目標", "/report/goals"],
    ["提案", "AIの目標・セット数の提案を、採用する", "/report/suggest"],
  ])}
${group("送信と実行", [
    ["バックアップ", "設定と記録を、ファイルに書き出す・戻す", "/report/backup"],
    ["送信の設定", "朝のまとめ、日報、週報の曜日と時刻", "/report/settings"],
    ["実行", "同期、レポートの作成と送信", "/report/run"],
    ["Telegramの接続", "ボットの接続を、設定し直す", "/telegram/setup"],
    ["Garminのワークアウトの診断", "時計のワークアウトが読めるかの診断", "/report/diag"],
  ])}`;
}

const loginForm = (message = ""): string =>
  `<h1>健康管理</h1><div class="sub">管理パスワードを、一度だけ入力してください（30日間、この端末で開けます）。</div>${message ? `<p><b>${escapeHtml(message)}</b></p>` : ""}<form method="post" action="/report/home"><input type="password" name="password" autocomplete="current-password" placeholder="管理パスワード" required><button>開く</button></form>`;

export function renderTab(d: Data, query: URLSearchParams): { title: string; body: string; tab: string } {
  const tab = query.get("tab") ?? "home";
  switch (tab) {
    case "log":
      return { title: "記録・予定", body: tabLog(d), tab };
    case "analysis":
      return { title: "分析", body: tabAnalysis(d, query), tab };
    case "plan":
      return { title: "ワークアウト", body: tabPlan(d), tab };
    case "body":
      return { title: "ボディ", body: tabBody(d, query), tab };
    case "coach":
      return { title: "コーチ", body: tabCoach(d, query), tab };
    case "settings":
      return { title: "設定", body: tabSettings(), tab };
    default:
      return { title: "ホーム", body: tabHome(d, query), tab: "home" };
  }
}

export const HOME_PATHS = ["/report/home", "/report/home.webmanifest", "/report/home-icon.png", "/report/splash.png", "/report/backup", "/report/backup/file"];

function backupPage(last: string | null, auto: string | null, msg: string): string {
  return `<a class="back" href="/report/home?tab=settings">‹ 設定</a>
${msg ? `<div class="card"><b>${escapeHtml(msg)}</b></div>` : ""}
<div class="sub">設定（目標、部位の目標、種目の設定、予定、コーチの提案など）と、記録（ワークアウト、体組成）を、1つのファイルにします。パスワードや各サービスの鍵は、含みません。</div>
<h2>自動のバックアップ</h2><div class="card"><div>7日ごとの夜22時以降に、Telegramのチャットへ、バックアップのファイルを自動で送ります。毎回、同じメッセージのファイルを入れ替えるので、チャットには1つだけ残ります。</div><div class="sub" style="margin-top:6px">前回：${auto ? escapeHtml(auto) : "まだありません"}（ボタンで送った日も、ここに記録されます）</div><form method="post" action="/report/backup"><input type="hidden" name="send" value="1"><button type="submit">いますぐ、Telegramに送る</button></form></div>
<h2>戻す</h2><div class="card"><div class="sub" style="margin-bottom:6px">Telegramに届いたファイルなどを選ぶと、その内容で上書きします（ファイルに無い項目は、そのままです）。</div><form method="post" action="/report/backup" enctype="multipart/form-data"><input type="file" name="file" accept=".json,application/json"><button type="submit">このファイルで復元する</button></form></div>`;
}

/** The plans whose weight probably needs updating (for the Telegram notice). */
/** Records and a lighter-week suggestion for the morning notice. */
export async function currentInsights(kv: KvLike, now: Date): Promise<{ records: PersonalRecord[]; deload: DeloadCheck }> {
  const today = japanTime(now).date;
  const [raw, aliases, overrides] = await Promise.all([loadWorkouts(kv, shiftDate(today, -60)), loadAliases(kv), loadGroupOverrides(kv)]);
  const split = splitMixedWorkouts(stripWarmups(applyAliases(raw, aliases), await loadExerciseSettings(kv)), overrides);
  const conditions = (await Promise.all([0, 1, 2, 3, 4].map((i) => loadCondition(kv, shiftDate(today, -i))))).filter((c): c is Condition => c !== null);
  return { records: detectRecords(split, today, 3), deload: deloadCheck(split, conditions, today) };
}

export async function currentPlanUpdates(kv: KvLike, now: Date): Promise<PlanUpdate[]> {
  const today = japanTime(now).date;
  const [raw, aliases, overrides, settings] = await Promise.all([loadWorkouts(kv, shiftDate(today, -60)), loadAliases(kv), loadGroupOverrides(kv), loadExerciseSettings(kv)]);
  const hidden = await loadHiddenWorkouts(kv);
  const named = stripWarmups(applyAliases(raw, aliases), settings).filter((w) => !hidden.includes(w.name));
  return visibleUpdates(withAdvice(planUpdates(named), adviseExercises(splitMixedWorkouts(named, overrides), settings, today)), await loadPlanAcks(kv));
}

/** For the morning message: today's plans, and what to train when (the recommended workouts, and the best free time). */
export async function currentDayBrief(kv: KvLike, now: Date): Promise<string[]> {
  const d = await gather(kv, now, {});
  suggestToday(d, new URLSearchParams()); // decides d.suggestedNow
  const months = await loadMonthsFor(kv, [d.today]);
  const v = dayView(months[d.today.slice(0, 7)] ?? {}, await loadRoutine(kv), d.today, await loadRecurring(kv));
  const lines = [`・今日の予定：${describeDay(v)}`];
  const free = (["eve", "pm", "am"] as const).find((s) => !v.busy.includes(s));
  const names = d.suggestedNow;
  if (names.length) lines.push(`・今日のおすすめ：${names.join(" ＋ ")}（約${d.suggestedMinutes}分）${free ? `　${{ eve: "夕方以降", pm: "午後", am: "午前" }[free]}が空いています` : "　今日は予定が詰まっています。短めに"}`);
  return lines;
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
  if (path === "/report/splash.png") {
    const b64 = SPLASH[url.searchParams.get("s") ?? ""];
    if (!b64) return new Response("not found", { status: 404 });
    return new Response(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)), { headers: { "Content-Type": "image/png", "Cache-Control": "public, max-age=604800" } });
  }
  if (path === "/report/home-icon.png") {
    const bytes = Uint8Array.from(atob(ICON_BASE64), (c) => c.charCodeAt(0));
    return new Response(bytes, { headers: { "Content-Type": "image/png", "Cache-Control": "public, max-age=604800" } });
  }
  const password = env.MCP_ADMIN_PASSWORD;
  if (!password) return shell("未設定", "home", "<p>MCP_ADMIN_PASSWORD が、サーバーに見つかりません。</p>", 503, undefined, false);

  if (path === "/report/backup" || path === "/report/backup/file") {
    if (!(await sessionValid(request.headers.get("Cookie"), password, now))) return shell("健康管理", "home", loginForm(), 200, undefined, false);
    const today = jstDate(now);
    if (path === "/report/backup/file") {
      const { json } = await buildBackup(kv, today);
      return new Response(json, { headers: { "Content-Type": "application/json; charset=utf-8", "Content-Disposition": `attachment; filename="health-backup-${today}.json"`, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
    }
    let msg = "";
    if (request.method === "POST") {
      const form = await request.formData();
      if (String(form.get("send") ?? "") === "1") {
        msg = (await sendBackupToTelegram(env as BackupEnv, kv, now, hooks.fileCall)).message;
      } else {
        const file = form.get("file");
        const text = file && typeof file !== "string" ? await (file as Blob).text() : "";
        msg = text ? (await restoreBackup(kv, text)).message : "ファイルが選ばれていません。";
      }
    }
    return shell("バックアップ", "settings", backupPage(await lastBackup(kv), await lastAutoBackup(kv), msg), 200);
  }

  const render = async (cookie?: string): Promise<Response> => {
    const data = await gather(kv, now, hooks);
    const tabName = url.searchParams.get("tab") ?? "home";
    if (tabName === "log") data.cal = await loadCalView(kv, url.searchParams, data.today);
    if (!["log", "analysis", "plan", "body", "coach", "settings"].includes(tabName)) {
      const dq = url.searchParams.get("date");
      const sel = isDate(dq) ? dq : data.today;
      const stripList = stripDays(data.today, url.searchParams.get("from"), sel);
      const nextMon = nextWeekStart(data.today);
      data.homeCal = { months: await loadMonthsFor(kv, [...sundayWeek(sel), ...stripList, sel, ...Array.from({ length: 7 }, (_, i) => shiftDate(nextMon, i))]), routine: await loadRoutine(kv), recurring: await loadRecurring(kv) };
      data.backupLast = await lastBackup(kv);
    }
    const { title, body, tab } = renderTab(data, url.searchParams);
    return shell(title, tab, body, 200, cookie, true, { plan: data.updates.length });
  };

  if (request.method === "POST" && (await sessionValid(request.headers.get("Cookie"), password, now))) {
    const form = await request.formData();
    if (String(form.get("action") ?? "") === "answer") {
      await applyAnswer(kv, jstDate(now), String(form.get("ex") ?? ""), String(form.get("kind") ?? ""), String(form.get("value") ?? ""));
      return new Response(null, { status: 303, headers: { Location: String(form.get("back") ?? "") === "plan" ? "/report/home?tab=plan" : "/report/home?tab=home", "Cache-Control": "no-store" } });
    }
    if (String(form.get("action") ?? "") === "answer-all") {
      const today = jstDate(now);
      for (const q of await pendingQuestions(kv, today)) {
        if (q.kind === "rp") await applyAnswer(kv, today, q.exercise, "rp", "0");
        else if (q.kind === "wu") await applyAnswer(kv, today, q.exercise, "wu", "1");
      }
      return new Response(null, { status: 303, headers: { Location: "/report/home?tab=home", "Cache-Control": "no-store" } });
    }
    const action = String(form.get("action") ?? "");
    if (action === "cal-save") {
      const ym = await saveMonthForm(kv, form);
      return new Response(null, { status: 303, headers: { Location: ym ? `/report/home?tab=log&view=input&month=${ym}&msg=${encodeURIComponent("予定を保存しました。")}` : "/report/home?tab=log", "Cache-Control": "no-store" } });
    }
    if (action === "cal-recur-save") {
      const ym = await saveRecurringForm(kv, form);
      return new Response(null, { status: 303, headers: { Location: ym ? `/report/home?tab=log&view=input&month=${ym}&msg=${encodeURIComponent("毎週の予定を保存しました。")}` : "/report/home?tab=log", "Cache-Control": "no-store" } });
    }
    if (action === "cal-save-day") {
      const date = await saveDayForm(kv, form);
      return new Response(null, { status: 303, headers: { Location: date ? `/report/home?tab=log&view=cal&month=${date.slice(0, 7)}&date=${date}` : "/report/home?tab=log", "Cache-Control": "no-store" } });
    }
    const back = (msg = ""): Response => new Response(null, { status: 303, headers: { Location: `/report/home?tab=coach${msg ? `&msg=${encodeURIComponent(msg)}` : ""}`, "Cache-Control": "no-store" } });
    if (action === "plan-ack") {
      const mode = String(form.get("mode") ?? "") as AckMode;
      if (["done", "mute", "mute-plan", "unmute", "unmute-plan"].includes(mode)) await ackPlanUpdate(kv, mode, String(form.get("plan") ?? "").slice(0, 80), String(form.get("exercise") ?? "").slice(0, 80), String(form.get("value") ?? "").slice(0, 40));
      return new Response(null, { status: 303, headers: { Location: "/report/home?tab=plan", "Cache-Control": "no-store" } });
    }
    if (action === "coach-brief") {
      const text = await ensureBrief(env, kv, now, true, hooks.ai);
      return new Response(null, { status: 303, headers: { Location: "/report/home" + (text ? "" : "?tab=coach&msg=" + encodeURIComponent("AIが今は使えません。少し待って、もう一度試してください。")), "Cache-Control": "no-store" } });
    }
    if (action === "coach-ask") {
      const data = await gather(kv, now, hooks);
      const weather = await ensureWeather(kv, data.today);
      const result = await askCoach(env, kv, now, coachContext(data, weather), String(form.get("question") ?? ""), hooks.ai);
      return back(result.ok ? "" : `答えを作れませんでした（${result.error}）。少し待って、もう一度送ってください。`);
    }
    if (action === "coach-decide") {
      const done = await decideProposal(kv, String(form.get("id") ?? ""), String(form.get("decision") ?? "") === "yes", jstDate(now));
      if (String(form.get("from") ?? "") === "body") return new Response(null, { status: 303, headers: { Location: `/report/home?tab=body&msg=${encodeURIComponent(done ?? "この提案は、すでに処理されています。")}`, "Cache-Control": "no-store" } });
      return back(done ?? "この提案は、すでに処理されています。");
    }
    if (action === "workout-hide") {
      await setWorkoutHidden(kv, String(form.get("plan") ?? ""), String(form.get("mode") ?? "") === "hide");
      return new Response(null, { status: 303, headers: { Location: "/report/home?tab=plan", "Cache-Control": "no-store" } });
    }
    if (action === "balance-focus") {
      await saveFocus(kv, form.getAll("focus").map(String));
      return new Response(null, { status: 303, headers: { Location: "/report/home?tab=analysis", "Cache-Control": "no-store" } });
    }
    if (action === "goal-review") {
      const data = await gather(kv, now, hooks);
      const text = await reviewGoals(kv, data, now);
      return new Response(null, { status: 303, headers: { Location: `/report/home?tab=body&msg=${encodeURIComponent(text)}#goals`, "Cache-Control": "no-store" } });
    }
    if (action === "mid-rebuild") {
      const data = await gather(kv, now, hooks);
      const made = deriveMid(data.baseline, data.goals.long, data.levels, data.today, weeklySessions(data.split, data.today), 12, data.longPace?.actualFatPerWeekKg ?? null);
      let text = "中期目標を作れませんでした。長期目標に体重と体脂肪率を入れ、体の記録があるか確認してください。";
      if (made) {
        await saveGoals(kv, { ...data.goals, mid: made.goal });
        await saveMidState(kv, made.state);
        text = "今日から12週間の中期目標を作りました。";
      }
      return new Response(null, { status: 303, headers: { Location: `/report/home?tab=body&msg=${encodeURIComponent(text)}#goals`, "Cache-Control": "no-store" } });
    }
    if (action === "goal-consult") {
      const focus = (await loadFocus(kv)).filter((g) => (EXPECTED_GROUPS as readonly string[]).includes(g));
      const weeks = [8, 10, 12].includes(Number(form.get("weeks"))) ? Number(form.get("weeks")) : 12;
      const sessions = Math.min(6, Math.max(3, Math.round(Number(form.get("sessions")) || 4)));
      const note = String(form.get("note") ?? "").slice(0, 150);
      const question = `中期目標（${weeks}週間）の相談です。強化したい部位：${focus.length ? focus.join("・") : "特になし"}。週のトレーニング回数：${sessions}回。要望：${note || "なし"}。いまの体と時期を踏まえて、mid_goalの提案を1件（endDateは今日から${weeks}週間後、sessionsは${sessions}）と、時期を切り替えたほうがよければphaseの提案を1件出してください。detailsには、測れる指標を2〜3個入れてください（例：胸のセット数を週12→15、ベンチ系の重量を2.5kg更新）。`;
      const data = await gather(kv, now, hooks);
      const weather = await ensureWeather(kv, data.today);
      const result = await askCoach(env, kv, now, coachContext(data, weather), question, hooks.ai);
      const text = result.ok ? (result.proposals.length ? "コーチが案を作りました。下の承認待ちを確認してください。" : result.reply) : `案を作れませんでした（${result.error}）。少し待って、もう一度試してください。`;
      return new Response(null, { status: 303, headers: { Location: `/report/home?tab=body&msg=${encodeURIComponent(text)}#goals`, "Cache-Control": "no-store" } });
    }
    if (action === "coach-place") {
      const place = await setPlaceByName(kv, String(form.get("place") ?? ""));
      if (place) await ensureWeather(kv, jstDate(now), true);
      return back(place ? `天気の場所を「${place.name}」にしました。` : "その場所が見つかりませんでした。市区町村名で試してください。");
    }
    return render();
  }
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
