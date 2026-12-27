/**
 * Training reports on the existing 15-minute cron trigger.
 *
 *  1. Sync: new strength workouts (exercise, reps, weight per set) are read from Garmin and kept in KV.
 *     At most a few per tick, so the free plan's limits are respected; the first run catches up over a few ticks.
 *  2. Weekly report (the week's summary) and daily report (a short note after the day's training): each is sent on the
 *     weekdays and hour chosen at /report/settings. Facts are put together in code (weight-up rules, volume, records,
 *     goal progress); the AI only writes them up, and a plain version is sent if the AI is unavailable.
 *
 * Pages (password-protected where they change or run something):
 *   /report/run        sync now, preview or send the weekly / daily report
 *   /report/goals      long-term, mid-term and short-term goals
 *   /report/log        add a line for a session the watch did not record (gym machines etc.)
 *   /report/exercises  mark rest-pause exercises and set rep ranges
 */
import { fetchActivitySets } from "./activity-sets";
import { summarizeDailySummary, summarizeHrv, summarizeSleep } from "./format";
import { GarminClient } from "./garmin";
import { appPage, ensureBrief, handleHome, planStamp, sessionCookie, sessionValid } from "./home";
import { briefIsStale, redoAllowed, redoRecord } from "./coach";
import { extractCondition, hasCondition, latestCondition, saveCondition } from "./recovery";
import { autoBackup } from "./backup";
import { notifyDigest, handleTelegramWebhook, linkify, registerWebhook, reportButtons, siteOrigin } from "./telegram-bot";
import { unclassifiedDetails, unclassifiedExercises, applyGoalSuggestions, applyTargetSuggestions, loadSuggestions, makeSuggestions, renderSuggestions } from "./auto-suggest";
import { digestDue, isReportDue, japanTime, loadSchedule, markReportSent, sendTelegram, type ReportEnv, type ReportKind } from "./report-settings";
import { fetchWeighings, recentBodyComposition, type TanitaEnv } from "./tanita";
import { loadBodyComps } from "./bodycomp";
import { effectiveWeek, weekDigest } from "./calendar";
import { bodyBaseline, dailyReadings, keepHomeReadings, loadHomeReadings } from "./body-baseline";
import { aggregateSleep, collectTrends, DEFAULT_TREND_METRICS } from "./trends";
import {
  buildDailyFacts,
  buildFacts,
  composeGoalReview,
  loadPlanWeek,
  loadRoutine,
  nextWeekStart,
  shiftDate,
  saveRoutine,
  cleanBusy,
  SLOTS,
  SLOT_LABEL,
  type BusyMap,
  type Slot,
  correctExercise,
  defaultTargetOf,
  EXPECTED_GROUPS,
  loadGroupTargets,
  saveGroupTargets,
  loadGroupPlacement,
  saveGroupPlacement,
  placementOf,
  DEFAULT_PLACEMENT,
  MAX_SESSIONS_PER_PLACE,
  type GroupPlacement,
  type GroupTargets,
  composeReport,
  loadWorkout,
  manualId,
  MANUAL_GROUPS,
  aliasKey,
  mergeManualWorkout,
  parseGymLines,
  workoutFingerprint,
  DEFAULT_REP_MAX,
  DEFAULT_REP_MIN,
  defaultRepRange,
  markPullupFormOnce,
  resetRepRangesOnce,
  GOAL_LEVELS,
  knownExercises,
  loadExerciseSettings,
  loadGoals,
  loadGroupOverrides,
  saveGroupOverrides,
  parseGroupLines,
  groupOfExercise,
  loadWorkouts,
  loadWorkoutsNamed,
  loadAliases,
  saveAliases,
  parseAliasLines,
  saveExerciseSettings,
  saveGoals,
  saveWorkout,
  savedIds,
  type DailyFacts,
  type ExerciseSettings,
  type Goal,
  type GoalLevel,
  type Goals,
  type KvLike,
  type LlmEnv,
  type ReportFacts,
  type StoredExercise,
} from "./weekly-report";

export type ReportJobEnv = Env & ReportEnv & TanitaEnv & LlmEnv;

type Json = Record<string, unknown>;
type GarminApi = { get(path: string, params?: Record<string, unknown>): Promise<unknown> };

const SYNC_KEY = "workouts:last-sync";
const MANUAL_KEY = "manual:logs"; // free-text notes (the structured gym log is stored as workouts)
const ATTEMPTS_PREFIX = "report:attempts:";
const RUN_FAIL_KEY = "report:run-fails";
const SYNC_EVERY_MS = 2 * 3600 * 1000;
const SYNC_WINDOW_DAYS = 21;
const MAX_NEW_PER_TICK = 3;
const AUTO_REFRESH_DAYS = 3;
const AUTO_REFRESH_MAX = 3;
const MAX_ATTEMPTS_PER_DAY = 3;
const HISTORY_DAYS = 56;

const toSleep = summarizeSleep as unknown as (raw: unknown) => Json;
const toHrv = summarizeHrv as unknown as (raw: unknown) => Json[];
const toDaily = summarizeDailySummary as unknown as (raw: unknown) => Json;
const aggSleep = aggregateSleep as unknown as (items: unknown[]) => Json;
const trendsOf = collectTrends as unknown as (garmin: unknown, options: Json) => Promise<Json>;

function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

const message = (error: unknown): string => (error instanceof Error ? `${error.name}: ${error.message}`.slice(0, 200) : "unknown error");

function garminFor(env: ReportJobEnv): GarminClient {
  return new GarminClient(env.GARMIN_PERSONAL_API_KEY, env.OAUTH_KV);
}

// ---------------------------------------------------------------- 1. Sync workouts

export interface SyncResult {
  skipped?: boolean;
  strengthActivities: number;
  alreadySaved: number;
  saved: number;
  pending: number;
  failed: number;
  withoutSets: number;
  /** Saved workouts of the last days that were read again to pick up edits made in Garmin Connect. */
  refreshed: number;
  /** Of those, how many came back different (new name, changed reps or weights). */
  updated: number;
  error?: string;
}

function activityDate(a: Json): string | null {
  const local = typeof a.startTimeLocal === "string" ? a.startTimeLocal : null;
  if (local && /^\d{4}-\d{2}-\d{2}/.test(local)) return local.slice(0, 10);
  const gmt = typeof a.startTimeGMT === "string" ? a.startTimeGMT : null;
  if (gmt && /^\d{4}-\d{2}-\d{2}/.test(gmt)) return japanTime(new Date(`${gmt.replace(" ", "T")}Z`)).date;
  return null;
}

function isStrength(a: Json): boolean {
  const type = a.activityType;
  const key = typeof type === "string" ? type : type && typeof type === "object" ? String((type as Json).typeKey ?? "") : "";
  return /strength|fitness_equipment/i.test(key);
}

/** Reads new strength workouts from Garmin into KV. Throttled to every 2 hours unless `force`. */
export async function syncWorkouts(
  env: ReportJobEnv,
  now: Date,
  options: { force?: boolean; maxNew?: number; refreshDays?: number; maxRefresh?: number } = {},
): Promise<SyncResult> {
  const kv = env.OAUTH_KV as unknown as KvLike;
  const empty: SyncResult = { strengthActivities: 0, alreadySaved: 0, saved: 0, pending: 0, failed: 0, withoutSets: 0, refreshed: 0, updated: 0 };
  if (!options.force) {
    const last = Number((await kv.get(SYNC_KEY)) ?? "0");
    if (now.getTime() - last < SYNC_EVERY_MS) return { ...empty, skipped: true };
  }
  const garmin = garminFor(env);
  const today = japanTime(now).date;
  const raw = await (garmin as unknown as GarminApi).get("/activitylist-service/activities/search/activities", {
    start: 0,
    limit: 60,
    startDate: addDays(today, -SYNC_WINDOW_DAYS),
    endDate: today,
  });
  const strength = (Array.isArray(raw) ? (raw as Json[]) : []).filter(isStrength);
  const have = await savedIds(kv);
  const todo = strength.filter((a) => !have.has(String(a.activityId)));
  const result: SyncResult = { ...empty, strengthActivities: strength.length, alreadySaved: strength.length - todo.length };

  const limit = options.maxNew ?? MAX_NEW_PER_TICK;
  for (const activity of todo.slice(0, limit)) {
    const id = String(activity.activityId);
    const date = activityDate(activity);
    if (!date) {
      result.failed += 1;
      continue;
    }
    try {
      const sets = await fetchActivitySets(garmin, id);
      const exercises = Array.isArray(sets.exercises) ? (sets.exercises as StoredExercise[]) : [];
      if (!exercises.length) result.withoutSets += 1;
      await saveWorkout(kv, { activityId: id, date, name: String(activity.activityName ?? "筋トレ"), exercises, source: "garmin" });
      result.saved += 1;
    } catch {
      result.failed += 1;
      if (result.failed >= 2) break; // something is wrong: try again at the next tick
    }
  }
  result.pending = Math.max(0, todo.length - result.saved);

  // Read the recent, already saved workouts again: edits made in Garmin Connect afterwards (names, reps, weights) replace the old copy.
  // Only when nothing new is waiting, and never replace a copy that had sets with an empty answer.
  if (result.pending === 0 && result.failed === 0) {
    const refreshFrom = addDays(today, -(options.refreshDays ?? AUTO_REFRESH_DAYS));
    const again = strength
      .filter((a) => have.has(String(a.activityId)) && (activityDate(a) ?? "") >= refreshFrom)
      .slice(0, options.maxRefresh ?? AUTO_REFRESH_MAX);
    for (const activity of again) {
      const id = String(activity.activityId);
      const date = activityDate(activity);
      const old = await loadWorkout(kv, id);
      if (!date || !old || old.edited) continue;
      try {
        const sets = await fetchActivitySets(garmin, id);
        const exercises = Array.isArray(sets.exercises) ? (sets.exercises as StoredExercise[]) : [];
        result.refreshed += 1;
        if (!exercises.length && old.exercises.length) continue;
        const next = { activityId: id, date, name: String(activity.activityName ?? old.name), exercises, source: "garmin" as const };
        if (workoutFingerprint(next) !== workoutFingerprint(old)) {
          await saveWorkout(kv, next);
          result.updated += 1;
        }
      } catch {
        break; // try again at the next sync
      }
    }
    await kv.put(SYNC_KEY, String(now.getTime()));
  }
  return result;
}

// ---------------------------------------------------------------- 2. The reports

interface ManualLog {
  date: string;
  text: string;
}

async function loadManualLogs(kv: KvLike, since: string, until = "9999-12-31"): Promise<string[]> {
  try {
    const logs = JSON.parse((await kv.get(MANUAL_KEY)) ?? "[]") as ManualLog[];
    return (Array.isArray(logs) ? logs : []).filter((l) => l.date >= since && l.date <= until).map((l) => `${l.date} ${l.text}`);
  } catch {
    return [];
  }
}

async function addManualLog(kv: KvLike, entry: ManualLog): Promise<void> {
  let logs: ManualLog[] = [];
  try {
    const parsed = JSON.parse((await kv.get(MANUAL_KEY)) ?? "[]") as ManualLog[];
    logs = Array.isArray(parsed) ? parsed : [];
  } catch {
    logs = [];
  }
  logs.push(entry);
  await kv.put(MANUAL_KEY, JSON.stringify(logs.slice(-300)));
}

/** Keeps the JSON passed to the AI small. */
function compact(value: unknown, maxChars: number): unknown {
  const text = JSON.stringify(value);
  if (text.length <= maxChars) return value;
  return { note: "データが大きいため省略しました", keys: value && typeof value === "object" ? Object.keys(value as Json) : [] };
}

async function collectRecovery(env: ReportJobEnv, today: string): Promise<Json | null> {
  const garmin = garminFor(env) as unknown as GarminApi & { getAccessToken(): Promise<string> };
  const from = addDays(today, -7);
  const to = addDays(today, -1);
  try {
    await garmin.getAccessToken();
  } catch {
    return null;
  }
  const [sleep, hrv, trends] = await Promise.allSettled([
    garmin.get("/sleep-service/sleep/dailySleepSummariesByDate", { startDate: from, endDate: to }),
    garmin.get(`/hrv-service/hrv/daily/${from}/${to}`),
    trendsOf(garmin, { startDate: from, endDate: to, period: "week", metrics: DEFAULT_TREND_METRICS }),
  ]);
  const recovery: Json = {};
  if (sleep.status === "fulfilled") recovery.sleepWeek = aggSleep((Array.isArray(sleep.value) ? sleep.value : []).map(toSleep));
  if (hrv.status === "fulfilled") recovery.hrvDays = toHrv(hrv.value).slice(-7);
  if (trends.status === "fulfilled") recovery.trends = compact(trends.value, 4000);
  const dayRows = await collectDailyRows(garmin, from, to);
  if (dayRows.length) {
    recovery.dailyDays = dayRows;
    recovery.dailyDaysNote = "日別の安静時心拍と、あれば、ストレス・ボディバッテリー（最高・最低・充電量）・血中酸素（平均と最低）。血中酸素の最低値は、睡眠中の手首計測のためばらつきやすく、平均値を重視してください。"; // no English key names here: the gap check reads this text
  }
  return Object.keys(recovery).length ? (compact(recovery, 8000) as Json) : null;
}

const numOrNull = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const objOf = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});

/** One short row per day (resting heart rate, stress, Body Battery, SpO2) for the weekly recovery data. A day that cannot be read is left out. */
async function collectDailyRows(garmin: GarminApi, from: string, to: string): Promise<Json[]> {
  const dates: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) dates.push(d);
  const results = await Promise.allSettled(dates.map((calendarDate) => garmin.get("/usersummary-service/usersummary/daily", { calendarDate })));
  const rows: Json[] = [];
  results.forEach((r, i) => {
    if (r.status !== "fulfilled" || !r.value) return;
    const day = toDaily(r.value);
    const stress = objOf(day.stress);
    const battery = objOf(day.bodyBattery);
    const spo2 = objOf(day.spo2);
    const row: Json = {
      date: dates[i],
      restingHeartRate: numOrNull(objOf(day.heartRate).resting),
      stressAverage: numOrNull(stress.average),
      stressLevel: typeof stress.qualifier === "string" ? stress.qualifier : null,
      bodyBatteryHighest: numOrNull(battery.highest),
      bodyBatteryLowest: numOrNull(battery.lowest),
      bodyBatteryCharged: numOrNull(battery.charged),
      spo2Average: numOrNull(spo2.average),
      spo2Lowest: numOrNull(spo2.lowest),
    };
    const present = Object.fromEntries(Object.entries(row).filter(([, v]) => v !== null)); // a missing value is left out, so it is not mistaken for data
    if (Object.keys(present).length > 1) rows.push(present);
  });
  return rows;
}

/** Keeps the day's sleep / Body Battery / HRV, so the app screen and the muscle-recovery estimate can use them. */
async function keepCondition(kv: KvLike, date: string, recovery: Json | null, now: Date): Promise<void> {
  try {
    if (!recovery) return;
    const condition = extractCondition(date, recovery);
    if (hasCondition(condition)) await saveCondition(kv, condition, now);
  } catch {
    // the report does not depend on it
  }
}

/** Last night's sleep, HRV and today's Body Battery: the short version for the daily report. */
async function collectDailyRecovery(env: ReportJobEnv, today: string): Promise<Json | null> {
  const garmin = garminFor(env) as unknown as GarminApi & { getAccessToken(): Promise<string> };
  try {
    await garmin.getAccessToken();
  } catch {
    return null;
  }
  const [sleep, hrv, daily] = await Promise.allSettled([
    garmin.get("/sleep-service/sleep/dailySleep", { date: today }),
    garmin.get(`/hrv-service/hrv/daily/${today}/${today}`),
    garmin.get("/usersummary-service/usersummary/daily", { calendarDate: today }),
  ]);
  const recovery: Json = {};
  if (sleep.status === "fulfilled" && sleep.value) recovery.sleep = toSleep(sleep.value);
  if (hrv.status === "fulfilled") recovery.hrv = toHrv(hrv.value)[0];
  if (daily.status === "fulfilled" && daily.value) recovery.today = toDaily(daily.value);
  return Object.keys(recovery).length ? (compact(recovery, 5000) as Json) : null;
}

async function collectBody(env: ReportJobEnv): Promise<Json | null> {
  try {
    const summary = (await recentBodyComposition(env.OAUTH_KV as unknown as KvLike, env, 14)) as { days?: Json[] };
    const days = (summary.days ?? []).filter((d) => typeof d.weightKg === "number");
    if (!days.length) return null;
    const avg = (rows: Json[], field: string): number | null => {
      const values = rows.map((r) => r[field]).filter((v): v is number => typeof v === "number");
      return values.length ? Math.round((values.reduce((a, b) => a + b, 0) / values.length) * 100) / 100 : null;
    };
    const kv = env.OAUTH_KV as unknown as KvLike;
    const latest = days[days.length - 1]!;
    const lastDate = String(latest.date);
    const thisWeek = days.filter((d) => String(d.date) > addDays(lastDate, -7));
    const before = days.filter((d) => String(d.date) <= addDays(lastDate, -7));
    const weight = latest.weightKg as number;
    const diff = (a: number | null, b: number | null): number | null => (a !== null && b !== null ? Math.round((a - b) * 100) / 100 : null);
    // the high-accuracy sheet is the baseline for everything except weight: the home scale's body fat is shifted by the offset seen when both were measured
    const homeReadings = await keepHomeReadings(kv, dailyReadings(days as { date: string; weightKg?: unknown; bodyFatPercent?: unknown }[]));
    const baseline = bodyBaseline(await loadBodyComps(kv), homeReadings, lastDate);
    const shift = baseline?.source === "adjusted" ? baseline.offsetPoints ?? 0 : 0;
    const shifted = (v: number | null): number | null => (v === null ? null : Math.round((v + shift) * 10) / 10);
    const fat = baseline && baseline.bodyFatPercent !== null ? baseline.bodyFatPercent : typeof latest.bodyFatPercent === "number" ? latest.bodyFatPercent : null;
    return {
      latest: {
        date: lastDate,
        weightKg: weight,
        bodyFatPercent: fat,
        fatMassKg: fat === null ? null : Math.round(weight * fat) / 100,
        leanMassKgCalculated: fat === null ? null : Math.round(weight * (100 - fat)) / 100,
      },
      weekAverage: { weightKg: avg(thisWeek, "weightKg"), bodyFatPercent: shifted(avg(thisWeek, "bodyFatPercent")), days: thisWeek.length },
      weekBeforeAverage: { weightKg: avg(before, "weightKg"), bodyFatPercent: shifted(avg(before, "bodyFatPercent")), days: before.length },
      weightChangeKg: diff(avg(thisWeek, "weightKg"), avg(before, "weightKg")),
      bodyFatChangePoints: diff(avg(thisWeek, "bodyFatPercent"), avg(before, "bodyFatPercent")),
      highAccuracy: baseline && baseline.hqDate ? { date: baseline.hqDate, muscleMassKg: baseline.muscleMassKg, offsetPoints: baseline.offsetPoints, bodyFatSource: baseline.source, ageDays: baseline.hqAgeDays } : null,
      note:
        baseline?.source === "adjusted"
          ? `体重は家庭用の体組成計の値です。体脂肪率は、家庭用の値に、高精度の測定（${baseline.hqDate}）との差（${baseline.offsetPoints}ポイント）を加えた推定値です。筋肉量は${baseline.hqDate}の高精度の測定値です。leanMassKgCalculated は 体重×(100−体脂肪率) の計算値です。`
          : baseline?.source === "sheet"
            ? `体脂肪率は、高精度の測定（${baseline.hqDate}）の値です。体重は家庭用の値です。`
            : "体重は家庭用の体組成計の値です。体脂肪率は家庭用の参考値で、日々のぶれがあります。筋肉量は取得できません。leanMassKgCalculated は 体重×(100−体脂肪率) の計算値で、筋肉・骨・水分を含みます。",
    };
  } catch {
    return null;
  }
}

/** The weekly report's facts: the last 7 days, with the earlier weeks as history. */
export async function gatherFacts(env: ReportJobEnv, now: Date): Promise<ReportFacts> {
  const kv = env.OAUTH_KV as unknown as KvLike;
  const today = japanTime(now).date;
  const start = addDays(today, -6);
  const all = await loadWorkoutsNamed(kv, addDays(start, -HISTORY_DAYS));
  const workouts = all.filter((w) => w.date >= start && w.date <= today);
  const history = all.filter((w) => w.date < start);
  const [recovery, body] = await Promise.all([collectRecovery(env, today), collectBody(env)]);
  const facts = buildFacts({
    periodStart: start,
    periodEnd: today,
    workouts,
    history,
    settings: await loadExerciseSettings(kv),
    recovery,
    body,
    manualLogs: await loadManualLogs(kv, start),
    goals: await loadGoals(kv),
    targets: await loadGroupTargets(kv),
    planWeek: await effectiveWeek(kv, nextWeekStart(today), await loadPlanWeek(kv)),
    planRoutine: await loadRoutine(kv),
    placement: await loadGroupPlacement(kv),
  });
  try {
    const latest = (body as { latest?: { weightKg?: number; bodyFatPercent?: number | null } } | null)?.latest;
    facts.suggestionsText = renderSuggestions(await makeSuggestions(kv, all, today, latest ? { weightKg: latest.weightKg ?? null, bodyFatPercent: latest.bodyFatPercent ?? null } : null));
  } catch {
    // suggestions are optional: the report goes out without them
  }
  return facts;
}

/** The daily report's facts. Sent from 12:00 on it covers today; before that, yesterday. */
export async function gatherDailyFacts(env: ReportJobEnv, now: Date): Promise<DailyFacts> {
  const kv = env.OAUTH_KV as unknown as KvLike;
  const jst = japanTime(now);
  const date = jst.hour >= 12 ? jst.date : addDays(jst.date, -1);
  const weekday = new Date(`${date}T00:00:00Z`).getUTCDay(); // 0 = Sunday
  const weekStart = addDays(date, -weekday); // Sunday
  const all = await loadWorkoutsNamed(kv, addDays(weekStart, -7 - HISTORY_DAYS));
  const [recovery, body] = await Promise.all([collectDailyRecovery(env, jst.date), collectBody(env)]);
  await keepCondition(kv, jst.date, recovery, now);
  return buildDailyFacts({
    date,
    weekStart,
    today: all.filter((w) => w.date === date),
    weekSoFar: all.filter((w) => w.date >= weekStart && w.date <= date),
    previousWeek: all.filter((w) => w.date >= addDays(weekStart, -7) && w.date < weekStart),
    history: all.filter((w) => w.date < date),
    settings: await loadExerciseSettings(kv),
    recovery,
    body,
    manualLogs: await loadManualLogs(kv, date, date),
    goals: await loadGoals(kv),
    targets: await loadGroupTargets(kv),
  });
}

export interface JobResult {
  outcome: "not_due" | "done";
  sync?: SyncResult | { error: string };
  reports: {
    kind: ReportKind;
    outcome: "sent" | "send_failed" | "too_many_attempts" | "error" | "prepared" | "prepare_failed";
    provider?: string;
    telegramStatus?: number;
    /** Where the sent text came from: written ahead of time, written at send time, or an older advance copy (the fresh try failed). */
    source?: "prepared" | "fresh" | "stale_prepared";
  }[];
}

// ---- Texts written ahead of the send time, so the AI text is ready (and a busy AI can be retried) before it is due.

const PREPARED_PREFIX = "report:prepared:";
const PREPARE_ATTEMPTS_PREFIX = "report:prepare-attempts:";
const MAX_PREPARE_ATTEMPTS = 3;

interface Prepared {
  text: string;
  provider: string;
  cover: string;
  fingerprint: string;
}

/** The date a report sent now would cover (the daily report covers yesterday until noon, as in gatherDailyFacts). */
function coverDate(kind: ReportKind, now: Date): string {
  const jst = japanTime(now);
  return kind === "daily" && jst.hour < 12 ? addDays(jst.date, -1) : jst.date;
}

/** Changes whenever a saved workout is added, removed or corrected. */
async function dataFingerprint(kv: KvLike, now: Date): Promise<string> {
  const all = await loadWorkouts(kv, addDays(japanTime(now).date, -8));
  const joined = all.map((w) => `${w.activityId}:${workoutFingerprint(w)}`).join("\n");
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(joined)));
  return Array.from(digest.slice(0, 8), (b) => b.toString(16).padStart(2, "0")).join("");
}

async function loadPrepared(kv: KvLike, kind: ReportKind, now: Date): Promise<Prepared | null> {
  try {
    return JSON.parse((await kv.get(`${PREPARED_PREFIX}${kind}:${japanTime(now).date}`)) ?? "null") as Prepared | null;
  } catch {
    return null;
  }
}

/** In the hour before the send time, writes the AI text and keeps it. One try per cron tick, at most 3. Returns null when nothing was due. */
async function prepareOne(env: ReportJobEnv, now: Date, kind: ReportKind): Promise<JobResult["reports"][number] | null> {
  const kv = env.OAUTH_KV as unknown as KvLike;
  const schedule = await loadSchedule(kv, kind);
  const jst = japanTime(now);
  if (!schedule.enabled || !schedule.days.includes(jst.weekday) || schedule.hour < 1 || jst.hour !== schedule.hour - 1) return null;
  if (await loadPrepared(kv, kind, now)) return null;
  const attemptsKey = `${PREPARE_ATTEMPTS_PREFIX}${kind}:${jst.date}`;
  const attempts = Number((await kv.get(attemptsKey)) ?? "0");
  if (attempts >= MAX_PREPARE_ATTEMPTS) return null;
  await kv.put(attemptsKey, String(attempts + 1), { expirationTtl: 2 * 86400 });
  try {
    const facts = kind === "daily" ? await gatherDailyFacts(env, now) : await gatherFacts(env, now);
    const { text, provider } = await composeReport(env, facts);
    if (provider === "none") return { kind, outcome: "prepare_failed" }; // the plain text is not worth keeping: try again at the next tick
    const prepared: Prepared = { text, provider, cover: coverDate(kind, now), fingerprint: await dataFingerprint(kv, now) };
    await kv.put(`${PREPARED_PREFIX}${kind}:${jst.date}`, JSON.stringify(prepared), { expirationTtl: 2 * 86400 });
    return { kind, outcome: "prepared", provider };
  } catch {
    return { kind, outcome: "prepare_failed" };
  }
}

/** The weekly report ends with next week's plans (to check, and to fill in what is missing). */
async function scheduleBlock(kv: KvLike, now: Date): Promise<string> {
  try {
    const start = nextWeekStart(japanTime(now).date);
    const days = await weekDigest(kv, start);
    const open = days.filter((d) => !d.confirmed).length;
    const names = ["日", "月", "火", "水", "木", "金", "土"];
    return `■来週の予定（${start.slice(5).replace("-", "/")}〜${shiftDate(start, 6).slice(5).replace("-", "/")}）\n${days.map((d) => `${names[d.weekday]} ${d.date.slice(5).replace("-", "/")}　${d.text}${d.confirmed ? "" : "（基本）"}`).join("\n")}\n${open ? `${open}日は、基本の予定のままです。` : ""}抜けている予定があれば、入力してください：/report/home?tab=log&view=input&month=${start.slice(0, 7)}`;
  } catch {
    return "";
  }
}

async function runOne(env: ReportJobEnv, now: Date, kind: ReportKind): Promise<JobResult["reports"][number] | null> {
  const kv = env.OAUTH_KV as unknown as KvLike;
  if (!(await isReportDue(kv, now, kind))) return prepareOne(env, now, kind);
  const key = `${ATTEMPTS_PREFIX}${kind}:${japanTime(now).date}`;
  const attempts = Number((await kv.get(key)) ?? "0");
  if (attempts >= MAX_ATTEMPTS_PER_DAY) return { kind, outcome: "too_many_attempts" };
  await kv.put(key, String(attempts + 1), { expirationTtl: 2 * 86400 });
  try {
    // Use the text written ahead of time when no workout has changed since; otherwise write a fresh one.
    const prepared = await loadPrepared(kv, kind, now);
    const usable = prepared && prepared.cover === coverDate(kind, now) && prepared.fingerprint === (await dataFingerprint(kv, now));
    let text: string;
    let provider: string;
    let source: "prepared" | "fresh" | "stale_prepared";
    if (usable) {
      ({ text, provider } = prepared);
      source = "prepared";
    } else {
      const facts = kind === "daily" ? await gatherDailyFacts(env, now) : await gatherFacts(env, now);
      ({ text, provider } = await composeReport(env, facts));
      source = "fresh";
      if (provider === "none" && prepared) {
        // The AI is not answering now: an AI text from before beats a bare summary, with a note that it may miss the latest records.
        text = `${prepared.text}\n\n（配信前に作成した文章です。その後の記録は反映されていない場合があります）`;
        provider = prepared.provider;
        source = "stale_prepared";
      }
    }
    const origin = await siteOrigin(kv);
    if (kind === "weekly") text = `${text}\n\n${await scheduleBlock(kv, now)}`;
    const sent = await sendTelegram(env, linkify(text, origin), reportButtons(text, origin) ?? undefined);
    if (sent.ok) await markReportSent(kv, now, kind);
    if (sent.ok) {
    }
    return { kind, outcome: sent.ok ? "sent" : "send_failed", provider, source, telegramStatus: sent.status || undefined };
  } catch {
    return { kind, outcome: "error" };
  }
}

/** When the sync result says Garmin refused the key (401 / 403), tell the person (one message a day, shared with alertIfKeyProblem). */
async function notifyGarminKeyProblem(env: ReportJobEnv, now: Date, sync: JobResult["sync"]): Promise<void> {
  const error = (sync as { error?: string } | undefined)?.error;
  if (!error || !/\b(401|403)\b/.test(error)) return;
  await alertIfKeyProblem(env, now, error);
}

const KEY_ALERT_PREFIX = "garmin:key-alert:";

/** True when a Garmin error looks like a rejected or expired Personal API key. */
export function looksLikeKeyProblem(text: string): boolean {
  return /\b(401|403)\b|unauthori[sz]ed|forbidden|expired|invalid.*key/i.test(text);
}

/** Tells the person, once a day, that the Garmin key probably needs renewing, with the steps. Returns true when a message was sent. */
export async function alertIfKeyProblem(env: ReportJobEnv, now: Date, errorText: string): Promise<boolean> {
  if (!looksLikeKeyProblem(errorText)) return false;
  const kv = env.OAUTH_KV as unknown as KvLike;
  const key = `${KEY_ALERT_PREFIX}${japanTime(now).date}`;
  if (await kv.get(key)) return false;
  const sent = await sendTelegram(
    env,
    "⚠️ Garminのデータを読み取れません。Personal APIキーの期限切れの可能性があります。\n\n直し方：\n1. Garmin Connectで、新しいPersonal APIキーを作る\n2. Cloudflareで、このWorkerの「設定」→「変数とシークレット」を開く\n3. GARMIN_PERSONAL_API_KEY を、新しいキーに置き換えて保存する\n4. 保存したあと、デプロイが終わるのを待つ\n\nこの通知は、1日に1回だけ送ります。",
  );
  if (sent.ok) await kv.put(key, "1", { expirationTtl: 2 * 86400 });
  return sent.ok;
}

/** One cron tick: sync new workouts, then send the daily and the weekly report if they are due. */
export async function runReportJob(env: ReportJobEnv, now: Date): Promise<JobResult> {
  try {
    await resetRepRangesOnce(env.OAUTH_KV as unknown as KvLike);
    await markPullupFormOnce(env.OAUTH_KV as unknown as KvLike);
  } catch {
    // tried again at the next run
  }
  let sync: JobResult["sync"];
  try {
    sync = await syncWorkouts(env, now);
  } catch (error) {
    sync = { error: message(error) };
    try {
      await alertIfKeyProblem(env, now, message(error));
    } catch {
      // the alert is a courtesy: the job goes on
    }
  }
  await notifyGarminKeyProblem(env, now, sync);
  const reports: JobResult["reports"] = [];
  for (const kind of ["daily", "weekly"] as const) {
    const r = await runOne(env, now, kind);
    if (r) reports.push(r);
  }
  // the morning check: questions about the exercises and plan weights to update, in one message (once a day)
  try {
    const kv = env.OAUTH_KV as unknown as KvLike;
    if (await digestDue(kv, now)) {
      // today's word from the coach (once a day), kept for the app screen and the message below; a failed try is not repeated for 2 hours
      const triedKey = `coach:brief-tried:${japanTime(now).date}`;
      const tried = Number((await kv.get(triedKey)) ?? "0");
      if (!tried || now.getTime() - tried > 2 * 3600 * 1000) {
        const text = await ensureBrief(env, kv, now);
        if (!text) await kv.put(triedKey, String(now.getTime()), { expirationTtl: 86400 });
      }
      await notifyDigest(env, kv, now);
    }
  } catch {
    // a courtesy message: the job goes on
  }
  // today's word was written before the night's data arrived (or the data changed since): write it again, at most 3 times a day, 30 minutes apart
  try {
    const kv = env.OAUTH_KV as unknown as KvLike;
    const date = japanTime(now).date;
    const condition = await latestCondition(kv, date, shiftDate);
    if (await briefIsStale(kv, date, condition, await planStamp(kv, date))) {
      const key = `coach:brief-redo:${date}`;
      const raw = await kv.get(key);
      if (redoAllowed(raw, now.getTime())) {
        await kv.put(key, redoRecord(raw, now.getTime()), { expirationTtl: 86400 });
        const text = await ensureBrief(env, kv, now, true);
        await kv.put(key, redoRecord(raw, now.getTime(), Boolean(text)), { expirationTtl: 86400 });
      }
    }
  } catch {
    // a courtesy: the job goes on
  }
  // the backup file to Telegram, every 7 days at night
  try {
    await autoBackup(env, env.OAUTH_KV as unknown as KvLike, now);
  } catch {
    // a courtesy copy: the job goes on
  }
  return { outcome: reports.length ? "done" : "not_due", sync, reports };
}

/** One log line per tick that did something: outcomes only, never health data. */
export function logReportJob(result: JobResult): void {
  const sync = result.sync as Partial<SyncResult> & { error?: string };
  const syncDid = Boolean(sync && !sync.skipped && ((sync.saved ?? 0) > 0 || (sync.updated ?? 0) > 0 || (sync.failed ?? 0) > 0 || sync.error));
  if (result.outcome === "not_due" && !syncDid) return;
  const entry: Record<string, unknown> = { event: "training_report", outcome: result.outcome };
  if (syncDid) entry.sync = { saved: sync.saved, updated: sync.updated, pending: sync.pending, failed: sync.failed, error: sync.error };
  if (result.reports.length) entry.reports = result.reports;
  console.log(entry);
}

// ---------------------------------------------------------------- Pages

const escapeHtml = (text: string): string =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

async function sameText(a: string, b: string): Promise<boolean> {
  const hash = async (text: string): Promise<Uint8Array> => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  const [x, y] = await Promise.all([hash(a), hash(b)]);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i]! ^ y[i]!;
  return diff === 0;
}

function page(title: string, body: string, status = 200): Response {
  return appPage(title, body, status);
}

const note = (text: string): string => (text ? `<p><strong>${escapeHtml(text)}</strong></p>` : "");
const PASSWORD_FIELD = `<label>管理パスワード<input type="password" name="password" autocomplete="current-password" required></label>`;

function runPage(output = "", text = ""): Response {
  return page(
    "レポートの実行",
    `${note(text)}${output}
<form method="post" action="/report/run">
${PASSWORD_FIELD}
<button name="action" value="sync">筋トレを今すぐ同期する</button>
<button name="action" value="resync">直近14日を読み直す（Garmin Connectで編集した後に）</button>
<h2>週報</h2>
<button name="action" value="weekly_preview">試し作成（この画面に表示。Telegramには送らない）</button>
<button name="action" value="weekly_send">今すぐTelegramに送る</button>
<h2>目標の確認</h2>
<button name="action" value="goals_preview">試し作成（この画面に表示）</button>
<button name="action" value="goals_send">今すぐTelegramに送る</button>
<h2>日報</h2>
<button name="action" value="daily_preview">試し作成（この画面に表示）</button>
<button name="action" value="daily_send">今すぐTelegramに送る</button>
</form>
<p style="font-size:14px">同期は、毎日自動でも行われます（2時間おき）。初回は、過去21日分を取り込むため、数回に分かれます。</p>`,
  );
}

function logPage(today: string, text = ""): Response {
  const options = MANUAL_GROUPS.map((g) => `<option value="${escapeHtml(g)}">${escapeHtml(g)}</option>`).join("");
  return page(
    "ジム記録の追加",
    `${note(text)}<p>時計に記録していない筋トレ（ジムのマシンなど）を、種目ごとに1行で入力します。部位別の量・不足部位の判定・重量アップの提案に使われます。</p>
<pre>レッグプレス 100kg×12,12,10
ラットプルダウン 45kg 3x10
懸垂 8,6,5</pre>
<form method="post" action="/report/log">
<input type="hidden" name="mode" value="gym">
<label>日付<input name="date" value="${escapeHtml(today)}" required></label>
<label>部位<select name="group" style="font-size:16px;padding:.6rem;width:100%">${options}</select></label>
<label>種目と重量・回数（1行に1種目）<textarea name="text" rows="5" required></textarea></label>
${PASSWORD_FIELD}
<button type="submit">追加する</button>
</form>
<h2>回数・重量の修正</h2>
<p style="font-size:14px">Garmin Connectで直した内容は、こちらには届きません。ここで直すと、その日のその種目のセットを置き換えます（以後、読み直しで上書きされません）。種目名は、レポートに出ている名前のとおりに入力します。重量を省くと、元の重量を引き継ぎます。</p>
<pre>インクラインディップス 7,6,6,4</pre>
<form method="post" action="/report/log">
<input type="hidden" name="mode" value="fix">
<label>日付<input name="date" value="${escapeHtml(today)}" required></label>
<label>種目と、直した後の回数（1行に1種目）<textarea name="text" rows="2" required></textarea></label>
${PASSWORD_FIELD}
<button type="submit">修正する</button>
</form>
<h2>ひとことメモ</h2>
<p style="font-size:14px">数字にならない出来事（体調・痛みなど）は、メモとして残せます。</p>
<form method="post" action="/report/log">
<input type="hidden" name="mode" value="note">
<label>日付<input name="date" value="${escapeHtml(today)}" required></label>
<label>メモ<textarea name="text" rows="3" required></textarea></label>
${PASSWORD_FIELD}
<button type="submit">メモを追加する</button>
</form>`,
  );
}

async function exercisesPage(kv: KvLike, today: string, text = ""): Promise<Response> {
  const names = await knownExercises(kv, addDays(today, -HISTORY_DAYS));
  const settings = await loadExerciseSettings(kv);
  const aliases = await loadAliases(kv);
  const overrides = await loadGroupOverrides(kv);
  const detected = names.map((n) => `${n} → ${groupOfExercise(n, null, overrides)}`);
  const groupForm = `<h2>種目の部位</h2>
<p style="font-size:14px">ジムのメニューのように、アクティビティの名前に部位がない記録は、種目ごとに部位を判定して、胸・背中・脚などに分けて集計します。判定が違う種目や「その他」になった種目は、1行に1つ、「種目名 = 部位」の形で入力します（部位：胸・背中・肩・脚・二頭筋・三頭筋・腹・その他）。</p>
${detected.length ? `<details><summary>いまの判定（${detected.length}種目）</summary><p style="font-size:13px">${detected.map(escapeHtml).join("<br>")}</p></details>` : ""}
<form method="post" action="/report/exercises">
<input type="hidden" name="mode" value="groups">
<label>種目の部位<textarea name="groups" rows="5">${escapeHtml(Object.entries(overrides).map(([from, to]) => `${from} = ${to}`).join("\n"))}</textarea></label>
${PASSWORD_FIELD}
<button type="submit">部位を保存する</button>
</form>`;
  const rawNames = [...new Set((await loadWorkouts(kv, addDays(today, -HISTORY_DAYS))).flatMap((w) => (w.source === "manual" ? [] : w.exercises.map((e) => e.exercise))))].sort((a, b) => a.localeCompare(b, "ja"));
  const subRows = rawNames
    .map((name, i) => `<tr><td>${escapeHtml(name)}<input type="hidden" name="so_${i}" value="${escapeHtml(name)}"></td><td><input name="sn_${i}" list="known-names" value="${escapeHtml(aliases[aliasKey(name)] ?? "")}" placeholder="そのまま" style="font-size:16px"></td></tr>`)
    .join("");
  const subForm = rawNames.length
    ? `<h2 id="subs">似た種目で登録している場合</h2>
<p style="font-size:14px">時計に同じ種目がなく、似た種目で登録しているときは、実際にやった種目名を入れます（例：リーニング・ダンベル・サイドレイズ → インクライン・ダンベル・サイドレイズ）。過去の記録も、まとめて同じ種目として数えます。空にすると、元に戻ります。</p>
<datalist id="known-names">${names.map((n) => `<option value="${escapeHtml(n)}">`).join("")}</datalist>
<form method="post" action="/report/exercises">
<input type="hidden" name="mode" value="subs">
<input type="hidden" name="subcount" value="${rawNames.length}">
<div style="overflow-x:auto"><table><tr><th>時計の種目名</th><th>実際にやった種目</th></tr>${subRows}</table></div>
${PASSWORD_FIELD}
<button type="submit">保存する</button>
</form>`
    : "";
  const aliasForm = `${subForm}<h2>名前の対応</h2>
<p style="font-size:14px">時計が種目名を記録できず、「lateral raise」のような英語名になるセットを、本来の種目にまとめます。1行に1つ、「英語名 = 日本語名」の形で入力します。</p>
<form method="post" action="/report/exercises">
<input type="hidden" name="mode" value="aliases">
<label>名前の対応<textarea name="aliases" rows="6">${escapeHtml(Object.entries(aliases).map(([from, to]) => `${from} = ${to}`).join("\n"))}</textarea></label>
${PASSWORD_FIELD}
<button type="submit">対応を保存する</button>
</form>
${groupForm}`;
  if (!names.length) return page("種目の設定", `${note(text)}<p>まだ種目が記録されていません。先に「実行」ページで、筋トレを同期してください。</p>${aliasForm}`);
  const rows = names
    .map((name, i) => {
      const s = settings[name] ?? {};
      return `<tr><td>${escapeHtml(name)}<input type="hidden" name="name_${i}" value="${escapeHtml(name)}"></td>
<td><input class="k" type="checkbox" name="rp_${i}" value="1"${s.style === "restpause" ? " checked" : ""}></td>
<td><input class="n" type="number" name="min_${i}" min="1" max="50" value="${s.repMin ?? defaultRepRange(name)[0]}"></td>
<td><input class="n" type="number" name="max_${i}" min="1" max="50" value="${s.repMax ?? defaultRepRange(name)[1]}"></td>
<td><input class="n" type="number" name="mw_${i}" min="1" max="500" step="0.5" value="${s.maxWeightKg ?? ""}" placeholder="なし"></td>
<td><input type="date" name="hu_${i}" value="${s.holdUntil ?? ""}" style="font-size:16px"></td></tr>`;
    })
    .join("");
  return page(
    "種目の設定",
    `${note(text)}<p>レストポーズを使う種目にチェックを入れます（チェックした種目は、重量アップを提案しません）。回数の範囲は、重量アップの判断に使います。マシンの上限kgを入れると、その重量では、重量アップを提案しません（Telegramの質問に答えると、自動で入ります）。ストレートで実施できているが、慣れるまで重量を上げたくない種目は、レストポーズではなく、「重量を据え置く」の日付を入れます。</p>
<form method="post" action="/report/exercises">
<div style="overflow-x:auto"><table><tr><th>種目</th><th>レスト<br>ポーズ</th><th>下限</th><th>上限</th><th>マシンの<br>上限kg</th><th>重量を据え置く<br>（この日まで）</th></tr>${rows}</table></div>
<input type="hidden" name="count" value="${names.length}">
${PASSWORD_FIELD}
<button type="submit">保存する</button>
</form>
${aliasForm}`,
  );
}

const WEEK_ORDER = [0, 1, 2, 3, 4, 5, 6]; // Sunday first
const WEEKDAY_NAMES = ["日", "月", "火", "水", "木", "金", "土"];

/** One row per weekday, side by side: the three time slots as toggles. */
function dayCards(prefix: string, busy: BusyMap): string {
  return WEEK_ORDER.map((d) => {
    const boxes = SLOTS.map(
      (s) => `<label class="tg"><input type="checkbox" name="${prefix}b_${d}_${s}" value="1"${busy[String(d)]?.includes(s) ? " checked" : ""}><span>${SLOT_LABEL[s]}</span></label>`,
    ).join("");
    return `<div class="rrow"><b>${WEEKDAY_NAMES[d]}</b>${boxes}</div>`;
  }).join("");
}

function readBusy(form: FormData, prefix: string): BusyMap {
  const busy: Record<string, Slot[]> = {};
  for (const d of WEEK_ORDER) busy[String(d)] = SLOTS.filter((s) => form.get(`${prefix}b_${d}_${s}`) === "1");
  return cleanBusy(busy);
}

async function planPage(kv: KvLike, _today: string, text = ""): Promise<Response> {
  const routine = await loadRoutine(kv);
  return page(
    "基本の予定",
    `${note(text)}<p>毎週ほぼ同じ予定（仕事など）がある時間帯に、チェックを入れます。「記録・予定」タブの予定入力で、各日の初期値になります。日ごとの変更や、ジム候補の日、個別の予定は、そちらで入力します。初期値は、平日の午前・午後が予定ありです。</p>
<form method="post" action="/report/plan">
<input type="hidden" name="mode" value="routine">
<div class="card">${dayCards("r_", routine)}</div>
${PASSWORD_FIELD}
<button type="submit">基本の予定を保存する</button>
</form>
<div class="links" style="margin-top:12px"><a href="/report/home?tab=log&view=input">日々の予定を入力する</a></div>`,
  );
}

async function targetsPage(kv: KvLike, text = ""): Promise<Response> {
  const [targets, placement] = [await loadGroupTargets(kv), await loadGroupPlacement(kv)];
  const select = (name: string, value: number): string =>
    `<select name="${name}" style="font-size:16px;padding:.6rem;width:100%">${Array.from({ length: MAX_SESSIONS_PER_PLACE + 1 }, (_, n) => `<option value="${n}"${n === value ? " selected" : ""}>${n}回</option>`).join("")}</select>`;
  const rows = EXPECTED_GROUPS.map((g) => {
    const where = placementOf(placement, g);
    return `<div style="border:1px solid #ccc;border-radius:8px;padding:.5rem .7rem;margin:.4rem 0"><b>${escapeHtml(g)}</b>
<label>週のセット数<input name="t_${escapeHtml(g)}" type="number" min="1" max="40" inputmode="numeric" value="${targets[g] ?? defaultTargetOf(g)}"></label>
<label>家（時計で）で、週に${select(`h_${escapeHtml(g)}`, where.home)}</label>
<label>ジムで、週に${select(`y_${escapeHtml(g)}`, where.gym)}</label></div>`;
  }).join("");
  return page(
    "部位ごとの週間目標",
    `${note(text)}<p>各部位を、1週間（日曜から）に何セットやるか、そのうち家とジムで何回に分けてやるかを決めます。日報と週報で進み具合を表示し、来週の予定にも使います。筋肥大の目安は、1部位あたり週10〜20セットです。複数回にすると、セット数を回数で割って、別の日に入れます。初期値は、脚はジム1回、胸は家2回とジム1回、背中は家1回とジム1回、肩・二頭筋・三頭筋は家1回です。</p>
<form method="post" action="/report/targets">${rows}
${PASSWORD_FIELD}
<button type="submit">保存する</button>
</form>`,
  );
}

function setupPage(text = ""): Response {
  return page(
    "Telegramの受信設定",
    `${note(text)}<p>ボットに送ったメッセージやボタンの操作を、このサービスが受け取れるようにします。最初に1回だけ押せば、あとは不要です（アドレスやパスワードを変えたときは、もう一度押してください）。</p>
<form method="post" action="/telegram/setup">${PASSWORD_FIELD}<button type="submit">受信設定をする</button></form>`,
  );
}

async function suggestPage(kv: KvLike, text = ""): Promise<Response> {
  const s = await loadSuggestions(kv);
  const parts: string[] = [];
  // exercises whose muscle group is not decided yet: choose from a list (worked out live, so a saved choice disappears at once)
  const today = japanTime(new Date()).date;
  const recentWorkouts = await loadWorkoutsNamed(kv, addDays(today, -56));
  const todo = unclassifiedExercises(recentWorkouts, today);
  const details = unclassifiedDetails(recentWorkouts, today);
  if (todo.length) {
    parts.push("<h2>部位を選んでください</h2><p style=\"font-size:14px\">次の種目は、名前から部位を判定できませんでした。選んで保存すると、胸・背中などの集計に入ります。</p>");
    todo.forEach((name) => {
      const options = MANUAL_GROUPS.filter((g) => g !== "その他").map((g) => `<option value="${escapeHtml(g)}">${escapeHtml(g)}</option>`).join("");
      parts.push(`<div style="border:1px solid #ccc;border-radius:8px;padding:.5rem .7rem;margin:.4rem 0"><b>${escapeHtml(name)}</b>${details[name] ? `<br><span style="font-size:13px">${escapeHtml(details[name]!).replace(/\n/g, "<br>")}</span>` : ""}<form method="post" action="/report/suggest"><input type="hidden" name="kind" value="group"><input type="hidden" name="name" value="${escapeHtml(name)}"><select name="group" style="font-size:16px;padding:.6rem;width:100%">${options}</select>${PASSWORD_FIELD}<button type="submit">この部位にする</button></form></div>`);
    });
  }
  if (s) {
    if (s.targets.length) {
      parts.push(`<h2>部位ごとの週セット数</h2>`);
      for (const t of s.targets) {
        parts.push(`<div style="border:1px solid #ccc;border-radius:8px;padding:.5rem .7rem;margin:.4rem 0"><b>${escapeHtml(t.group)}：${t.from}→${t.to}セット</b><br>${escapeHtml(t.reason)}<form method="post" action="/report/suggest"><input type="hidden" name="kind" value="target"><input type="hidden" name="group" value="${escapeHtml(t.group)}">${PASSWORD_FIELD}<button type="submit">採用する</button></form></div>`);
      }
    }
    if (s.goals.length) {
      parts.push(`<h2>目標の案</h2>`);
      for (const g of s.goals) {
        parts.push(`<div style="border:1px solid #ccc;border-radius:8px;padding:.5rem .7rem;margin:.4rem 0"><b>${escapeHtml(g.goal.title)}</b><br>${escapeHtml(g.goal.startDate)}〜${escapeHtml(g.goal.endDate)}<br>${escapeHtml(g.goal.details ?? "")}<br>${escapeHtml(g.reason)}<form method="post" action="/report/suggest"><input type="hidden" name="kind" value="goal"><input type="hidden" name="level" value="${g.level}">${PASSWORD_FIELD}<button type="submit">採用する</button></form></div>`);
      }
    }
    if (s.autoSetShort) parts.push("<p>短期目標は、来週分を自動で設定しました（/report/goals で確認・変更できます）。</p>");
    for (const n of s.notes) parts.push(`<p style="font-size:13px">${escapeHtml(n)}</p>`);
  }
  const body = parts.length ? parts.join("") : "<p>いまの提案はありません。週報を作ると、直近の記録から、提案が更新されます。</p>";
  return page("AIからの提案", `${note(text)}<p>目標や週のセット数を、記録から自動で提案します。採用したいものだけ、ボタンを押してください。押さなければ、今の設定のままです。${s ? `（${escapeHtml(s.madeOn)}時点）` : ""}</p>${body}`);
}

async function goalsPage(kv: KvLike, today: string, text = ""): Promise<Response> {
  const goals = await loadGoals(kv);
  const sections = GOAL_LEVELS.map(({ key, label, hint }) => {
    const g = goals[key] ?? ({} as Partial<Goal>);
    const v = (x: unknown): string => (x === null || x === undefined ? "" : escapeHtml(String(x)));
    return `<fieldset><legend>${escapeHtml(label)}</legend>
<p style="font-size:13px;margin:.2rem 0">${escapeHtml(hint)}</p>
<label>目標のタイトル<input name="${key}_title" value="${v(g.title)}" maxlength="80"></label>
<label>くわしい内容・計画<textarea name="${key}_details" rows="3" maxlength="600">${v(g.details)}</textarea></label>
<label>開始日（例 ${escapeHtml(today)}）<input name="${key}_start" value="${v(g.startDate)}" placeholder="YYYY-MM-DD"></label>
<label>終了日<input name="${key}_end" value="${v(g.endDate)}" placeholder="YYYY-MM-DD"></label>
<label>目標体重（kg・任意）<input name="${key}_weight" inputmode="decimal" value="${v(g.targetWeightKg)}"></label>
<label>目標体脂肪率（%・任意）<input name="${key}_fat" inputmode="decimal" value="${v(g.targetBodyFatPercent)}"></label>
<label>週あたりの筋トレ回数（任意）<input name="${key}_sessions" inputmode="numeric" value="${v(g.sessionsPerWeek)}"></label>
</fieldset>`;
  }).join("");
  return page(
    "目標の設定",
    `${note(text)}<p>長期・中期・短期の目標を、必要なものだけ入力します（タイトルを空にすると、その目標は削除されます）。週報で、期間の経過・必要なペース・節目の評価に使います。</p>
<form method="post" action="/report/goals">
${sections}
${PASSWORD_FIELD}
<button type="submit">保存する</button>
</form>`,
  );
}

const numberOrNull = (value: ReturnType<FormData["get"]>, min: number, max: number): number | null => {
  const text = String(value ?? "").trim();
  if (!text) return null;
  const n = Number(text);
  return Number.isFinite(n) && n >= min && n <= max ? n : null;
};

/** Reads the goals form. Returns an error text when a goal has a title but unusable dates. */
function readGoals(form: FormData): { goals: Goals; error?: string } {
  const goals: Goals = {};
  for (const { key, label } of GOAL_LEVELS) {
    const title = String(form.get(`${key}_title`) ?? "").trim();
    if (!title) continue;
    const startDate = String(form.get(`${key}_start`) ?? "").trim();
    const endDate = String(form.get(`${key}_end`) ?? "").trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate) || endDate < startDate) {
      return { goals, error: `${label}：開始日と終了日を、2026-12-07 の形で入力してください（終了日は開始日より後）。` };
    }
    goals[key] = {
      title: title.slice(0, 80),
      details: String(form.get(`${key}_details`) ?? "").trim().slice(0, 600),
      startDate,
      endDate,
      targetWeightKg: numberOrNull(form.get(`${key}_weight`), 30, 200),
      targetBodyFatPercent: numberOrNull(form.get(`${key}_fat`), 3, 60),
      sessionsPerWeek: numberOrNull(form.get(`${key}_sessions`), 1, 14),
    };
  }
  return { goals };
}

/** Which Garmin endpoints for workout plans does this account's Personal API answer? (read-only; asks a few addresses and shows what came back) */
const PLAN_PROBES: { label: string; path: string; params?: Record<string, string | number> }[] = [
  { label: "ワークアウト一覧", path: "/workout-service/workouts", params: { start: 0, limit: 5 } },
  { label: "ワークアウト一覧（別の形）", path: "/workout-service/workouts" },
  { label: "予定されたワークアウト", path: "/workout-service/schedule/2026/12" },
  { label: "カレンダー（12月）", path: "/calendar-service/year/2026/month/11" },
  { label: "トレーニングプラン", path: "/trainingplan-service/trainingplan/list" },
];

async function diagnose(request: Request, env: ReportJobEnv, kv: KvLike, state: { signedIn: boolean; passwordAccepted: boolean }): Promise<Response> {
  const form = (text = "", out = ""): Response =>
    page("Garminのワークアウトの診断", `${note(text)}<p>時計のワークアウト（ワークアウト）の中身が、読めるかを調べます。読み取りだけで、何も変更しません。</p>${out}<form method="post" action="/report/diag">${PASSWORD_FIELD}<button>診断する</button></form>`);
  if (!env.MCP_ADMIN_PASSWORD) return page("未設定", "<p>MCP_ADMIN_PASSWORD が、サーバーに見つかりません。</p>", 503);
  if (request.method === "GET") return form();
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, POST" } });
  if (!state.signedIn) {
    const fails = Number((await kv.get(RUN_FAIL_KEY)) ?? "0");
    if (fails >= 5) return page("しばらくお待ちください", "<p>パスワードの誤りが続いたため、15分間ロックしました。</p>", 429);
    const data = await request.formData();
    if (!(await sameText(String(data.get("password") ?? ""), env.MCP_ADMIN_PASSWORD))) {
      await kv.put(RUN_FAIL_KEY, String(fails + 1), { expirationTtl: 900 });
      return form("パスワードが違います。");
    }
    await kv.put(RUN_FAIL_KEY, "0", { expirationTtl: 60 });
    state.passwordAccepted = true;
  }
  const garmin = garminFor(env);
  const rows: string[] = [];
  for (const probe of PLAN_PROBES) {
    try {
      const body = await garmin.get(probe.path, probe.params);
      const text = JSON.stringify(body) ?? "";
      rows.push(`<tr><td>${escapeHtml(probe.label)}<br><small>${escapeHtml(probe.path)}</small></td><td><b>読めた</b><br><small>${escapeHtml(text.slice(0, 600))}${text.length > 600 ? "…" : ""}</small></td></tr>`);
    } catch (error) {
      const status = typeof (error as { status?: unknown }).status === "number" ? ` (${(error as { status: number }).status})` : "";
      rows.push(`<tr><td>${escapeHtml(probe.label)}<br><small>${escapeHtml(probe.path)}</small></td><td>読めません${status}<br><small>${escapeHtml(message(error).slice(0, 120))}</small></td></tr>`);
    }
  }
  return form("診断が終わりました。", `<table>${rows.join("")}</table>`);
}

/**
 * Handles /report/run, /report/log, /report/exercises and /report/goals. Returns null for other paths.
 * Anything that changes or runs something needs the admin password (locked for 15 minutes after 5 wrong ones).
 */
export async function handleReportAdmin(request: Request, env: ReportJobEnv, kvBinding: KvLike): Promise<Response | null> {
  const now = new Date();
  const password = env.MCP_ADMIN_PASSWORD;
  // signed in on the app screen (or earlier on one of these pages): no password box, no password question
  const signedIn = !!password && (await sessionValid(request.headers.get("Cookie"), password, now));
  const state = { signedIn, passwordAccepted: false };
  const response = await adminRoutes(request, env, kvBinding, state);
  if (!response || !password || response.headers.get("Content-Type")?.startsWith("text/html") !== true) return response;
  if (!signedIn && !state.passwordAccepted) return response;
  const headers = new Headers(response.headers);
  let html = await response.text();
  if (signedIn) html = html.split(PASSWORD_FIELD).join("");
  if (!signedIn && state.passwordAccepted) headers.append("Set-Cookie", await sessionCookie(password, now));
  return new Response(html, { status: response.status, headers });
}

async function adminRoutes(request: Request, env: ReportJobEnv, kvBinding: KvLike, state: { signedIn: boolean; passwordAccepted: boolean }): Promise<Response | null> {
  const path = new URL(request.url).pathname;
  const home = await handleHome(request, env, kvBinding, new Date(), {
    refreshCondition: async (at) => {
      const date = japanTime(at).date;
      await keepCondition(kvBinding, date, await collectDailyRecovery(env, date), at);
    },
    refreshBody: async (at) => {
      await keepHomeReadings(kvBinding, dailyReadings(await fetchWeighings(kvBinding, env, new Date(at.getTime() - 44 * 86400000), at)));
    },
  });
  if (home) return home;
  if (path === "/report/diag") return diagnose(request, env, kvBinding, state);
  if (path === "/telegram/webhook") return handleTelegramWebhook(request, env, kvBinding, undefined, new Date(), { refreshSuggestions: async () => void (await gatherFacts(env, new Date())) });
  if (!["/report/run", "/report/log", "/report/exercises", "/report/goals", "/report/targets", "/report/plan", "/report/suggest", "/telegram/setup"].includes(path)) return null;
  if (!env.MCP_ADMIN_PASSWORD) return page("未設定", "<p>MCP_ADMIN_PASSWORD が、サーバーに見つかりません。</p>", 503);
  const kv = kvBinding;
  const now = new Date();
  const today = japanTime(now).date;
  const show = (text = ""): Promise<Response> | Response =>
    path === "/telegram/setup" ? setupPage(text) : path === "/report/run" ? runPage("", text) : path === "/report/log" ? logPage(today, text) : path === "/report/goals" ? goalsPage(kv, today, text) : path === "/report/targets" ? targetsPage(kv, text) : path === "/report/plan" ? planPage(kv, today, text) : path === "/report/suggest" ? suggestPage(kv, text) : exercisesPage(kv, today, text);

  if (request.method === "GET") return show();
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, POST" } });

  const form = await request.formData();
  if (!state.signedIn) {
    const fails = Number((await kv.get(RUN_FAIL_KEY)) ?? "0");
    if (fails >= 5) return page("しばらくお待ちください", "<p>パスワードの誤りが続いたため、15分間ロックしました。</p>", 429);
    if (!(await sameText(String(form.get("password") ?? ""), env.MCP_ADMIN_PASSWORD))) {
      await kv.put(RUN_FAIL_KEY, String(fails + 1), { expirationTtl: 900 });
      return show("パスワードが違います。");
    }
    await kv.put(RUN_FAIL_KEY, "0", { expirationTtl: 60 });
    state.passwordAccepted = true;
  }

  if (path === "/telegram/setup") {
    const result = await registerWebhook(env, kv, new URL(request.url).origin);
    return setupPage(result.detail);
  }

  if (path === "/report/log") {
    const date = String(form.get("date") ?? "").trim();
    const text = String(form.get("text") ?? "").trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !text || text.length > 1000) return logPage(today, "日付は 2026-12-07 の形で、内容は1000文字以内で入力してください。");
    if (String(form.get("mode") ?? "gym") === "note") {
      await addManualLog(kv, { date, text });
      return logPage(today, "メモを追加しました。次のレポートに含まれます。");
    }
    if (String(form.get("mode") ?? "") === "fix") {
      const parsedFix = parseGymLines(text);
      if (parsedFix.errors.length || !parsedFix.exercises.length) return logPage(today, `読み取れない行があります（何も変更していません）：${parsedFix.errors.join(" / ") || "種目が見つかりません"}`);
      const dayWorkouts = await loadWorkouts(kv, date).then((all) => all.filter((w) => w.date === date));
      let fixed = 0;
      const missing: string[] = [];
      for (const ex of parsedFix.exercises) {
        const changed = correctExercise(dayWorkouts, ex.exercise, ex.sets);
        if (!changed.length) missing.push(ex.exercise);
        for (const w of changed) {
          await saveWorkout(kv, w);
          const i = dayWorkouts.findIndex((d) => d.activityId === w.activityId);
          if (i >= 0) dayWorkouts[i] = w;
          fixed += 1;
        }
      }
      return logPage(today, missing.length ? `見つからない種目：${missing.join("・")}（${date} の記録にある名前と同じか確認してください）。直せた分：${fixed}件` : `${fixed}件を修正しました。`);
    }
    const group = String(form.get("group") ?? "");
    if (!MANUAL_GROUPS.includes(group)) return logPage(today, "部位を選んでください。");
    const parsed = parseGymLines(text);
    if (parsed.errors.length) return logPage(today, `読み取れない行があります（何も保存していません）：${parsed.errors.join(" / ")}`);
    if (!parsed.exercises.length) return logPage(today, "種目が見つかりませんでした。");
    const merged = mergeManualWorkout(await loadWorkout(kv, manualId(date, group)), date, group, parsed.exercises);
    await saveWorkout(kv, merged);
    const sets = parsed.exercises.reduce((n, e) => n + e.sets.length, 0);
    return logPage(today, `${date} ${group}：${parsed.exercises.length}種目・${sets}セットを追加しました。次のレポートに含まれます。`);
  }

  if (path === "/report/plan") {
    if (String(form.get("mode") ?? "") === "routine") {
      await saveRoutine(kv, readBusy(form, "r_"));
      return planPage(kv, today, "いつもの予定を保存しました。");
    }
    return planPage(kv, today, "日ごとの予定は、「記録・予定」タブで入力してください。");
  }

  if (path === "/report/suggest") {
    const kind = String(form.get("kind") ?? "");
    if (kind === "target") {
      const n = await applyTargetSuggestions(kv, [String(form.get("group") ?? "")]);
      return suggestPage(kv, n ? "週のセット数を変更しました。" : "その提案は、すでにありません。");
    }
    if (kind === "goal") {
      const level = String(form.get("level") ?? "") as GoalLevel;
      const n = await applyGoalSuggestions(kv, [level]);
      return suggestPage(kv, n ? "目標を設定しました。" : "その提案は、すでにありません。");
    }
    if (kind === "group") {
      const name = String(form.get("name") ?? "").trim();
      const group = String(form.get("group") ?? "");
      if (!name || !MANUAL_GROUPS.includes(group)) return suggestPage(kv, "部位を読み取れませんでした。");
      await saveGroupOverrides(kv, { ...(await loadGroupOverrides(kv)), [aliasKey(name)]: group });
      return suggestPage(kv, `「${name}」を${group}にしました。次のレポートから反映されます。`);
    }
    return suggestPage(kv);
  }

  if (path === "/report/targets") {
    const next: GroupTargets = {};
    for (const g of EXPECTED_GROUPS) {
      const n = Number(form.get(`t_${g}`));
      if (Number.isInteger(n) && n >= 1 && n <= 40 && n !== defaultTargetOf(g)) next[g] = n;
    }
    await saveGroupTargets(kv, next);
    const nextPlacement: GroupPlacement = {};
    const prior = await loadGroupPlacement(kv);
    const problems: string[] = [];
    for (const g of EXPECTED_GROUPS) {
      const home = Number(form.get(`h_${g}`));
      const gym = Number(form.get(`y_${g}`));
      if (!Number.isInteger(home) || !Number.isInteger(gym) || home < 0 || gym < 0 || home > MAX_SESSIONS_PER_PLACE || gym > MAX_SESSIONS_PER_PLACE) continue;
      if (home + gym < 1) {
        problems.push(g);
        if (prior[g]) nextPlacement[g] = prior[g]!;
        continue;
      }
      const base = DEFAULT_PLACEMENT[g]!;
      if (home !== base.home || gym !== base.gym) nextPlacement[g] = { home, gym };
    }
    await saveGroupPlacement(kv, nextPlacement);
    return targetsPage(kv, problems.length ? `保存しました。ただし、${problems.join("・")}は、家とジムの回数が両方0のため、前の設定のままです。` : "保存しました。");
  }

  if (path === "/report/goals") {
    const { goals, error } = readGoals(form);
    if (error) return goalsPage(kv, today, error);
    await saveGoals(kv, goals);
    return goalsPage(kv, today, "保存しました。");
  }

  if (path === "/report/exercises" && String(form.get("mode") ?? "") === "groups") {
    const { overrides, errors } = parseGroupLines(String(form.get("groups") ?? ""));
    if (errors.length) return exercisesPage(kv, today, `読み取れない行があります（何も保存していません）：${errors.join(" / ")}`);
    await saveGroupOverrides(kv, overrides);
    return exercisesPage(kv, today, "種目の部位を保存しました。次のレポートから反映されます。");
  }

  if (path === "/report/exercises" && String(form.get("mode") ?? "") === "subs") {
    const count = Math.min(400, Number(form.get("subcount") ?? "0") || 0);
    const next: Record<string, string> = { ...(await loadAliases(kv)) };
    for (let i = 0; i < count; i++) {
      const original = String(form.get(`so_${i}`) ?? "").trim();
      if (!original) continue;
      const key = aliasKey(original);
      const target = String(form.get(`sn_${i}`) ?? "").trim().slice(0, 60);
      if (!target || aliasKey(target) === key) delete next[key];
      else next[key] = target;
    }
    await saveAliases(kv, next);
    return exercisesPage(kv, today, "種目の対応を保存しました。過去の記録も、まとめて数え直します。");
  }

  if (path === "/report/exercises" && String(form.get("mode") ?? "") === "aliases") {
    const { aliases, errors } = parseAliasLines(String(form.get("aliases") ?? ""));
    if (errors.length) return exercisesPage(kv, today, `読み取れない行があります（何も保存していません）：${errors.join(" / ")}`);
    await saveAliases(kv, aliases);
    return exercisesPage(kv, today, "名前の対応を保存しました。次のレポートから反映されます。");
  }

  if (path === "/report/exercises") {
    const count = Math.min(200, Number(form.get("count") ?? "0") || 0);
    const before = await loadExerciseSettings(kv);
    const next: ExerciseSettings = {};
    for (let i = 0; i < count; i++) {
      const name = String(form.get(`name_${i}`) ?? "");
      if (!name) continue;
      const min = Number(form.get(`min_${i}`));
      const max = Number(form.get(`max_${i}`));
      const machineMax = Number(form.get(`mw_${i}`));
      const old = before[name] ?? {};
      const setting: ExerciseSettings[string] = {};
      if (old.raiseOkKg !== undefined) setting.raiseOkKg = old.raiseOkKg; // answers given to the questions are kept
      if (old.maxCheckedKg !== undefined) setting.maxCheckedKg = old.maxCheckedKg;
      if (old.wuAsked) setting.wuAsked = true;
      if (old.warmupSets !== undefined) setting.warmupSets = old.warmupSets;
      if (form.get(`rp_${i}`) === "1") setting.style = "restpause";
      if (Number.isInteger(min) && Number.isInteger(max) && min >= 1 && max <= 50 && min < max && (min !== defaultRepRange(name)[0] || max !== defaultRepRange(name)[1])) {
        setting.repMin = min;
        setting.repMax = max;
      }
      if (String(form.get(`mw_${i}`) ?? "").trim() !== "" && Number.isFinite(machineMax) && machineMax > 0 && machineMax <= 500) setting.maxWeightKg = machineMax;
      const holdUntil = String(form.get(`hu_${i}`) ?? "");
      if (/^\d{4}-\d{2}-\d{2}$/.test(holdUntil)) setting.holdUntil = holdUntil;
      if (old.incrementKg !== undefined) setting.incrementKg = old.incrementKg;
      if (Object.keys(setting).length) next[name] = setting;
    }
    await saveExerciseSettings(kv, next);
    return exercisesPage(kv, today, "保存しました。");
  }

  // /report/run
  const action = String(form.get("action") ?? "");
  try {
    if (action === "sync" || action === "resync") {
      const r = await syncWorkouts(env, now, action === "resync" ? { force: true, maxNew: 6, refreshDays: 14, maxRefresh: 6 } : { force: true, maxNew: 6 });
      const lines = [
        `筋トレのアクティビティ：${r.strengthActivities}件（保存済み ${r.alreadySaved}件）`,
        `今回の取り込み：${r.saved}件 / 失敗 ${r.failed}件 / セット情報なし ${r.withoutSets}件`,
        `読み直し：${r.refreshed}件 / 内容が変わっていた分 ${r.updated}件`,
        r.pending > 0 ? `まだ取り込めていない分：${r.pending}件（もう一度押すか、自動の同期を待ってください）` : "取り込みは完了しています。",
      ];
      return runPage(`<pre>${escapeHtml(lines.join("\n"))}</pre>`);
    }
    const goalsMatch = /^goals_(preview|send)$/.exec(action);
    if (goalsMatch) {
      const { text, provider } = await composeGoalReview(env, await gatherFacts(env, now));
      let status = `目標の確認を作成：${provider === "none" ? "AIなしの簡易版" : provider}`;
      if (goalsMatch[1] === "send") {
        const sent = await sendTelegram(env, linkify(text, await siteOrigin(kv)), reportButtons(text, await siteOrigin(kv)) ?? undefined);
        status += sent.ok ? " / Telegramに送りました" : ` / 送信失敗：${sent.detail}`;
      }
      return runPage(`<pre>${escapeHtml(text)}</pre>`, status);
    }
    const match = /^(weekly|daily)_(preview|send)$/.exec(action);
    if (match) {
      const kind = match[1] as ReportKind;
      const facts = kind === "daily" ? await gatherDailyFacts(env, now) : await gatherFacts(env, now);
      const { text, provider } = await composeReport(env, facts);
      let status = `${kind === "daily" ? "日報" : "週報"}を作成：${provider === "none" ? "AIなしの簡易版" : provider}`;
      if (match[2] === "send") {
        const sent = await sendTelegram(env, linkify(text, await siteOrigin(kv)), reportButtons(text, await siteOrigin(kv)) ?? undefined);
        status += sent.ok ? " / Telegramに送りました" : ` / 送信失敗：${sent.detail}`;
        if (sent.ok) {
    }
      }
      return runPage(`<pre>${escapeHtml(text)}</pre>`, status);
    }
  } catch (error) {
    return runPage("", `失敗しました：${message(error)}`);
  }
  return runPage("", "操作が分かりませんでした。");
}

// ---- END OF report-job.ts ----
