/**
 * Recovery: the daily condition (sleep, Body Battery, HRV, resting heart rate) kept per day, and an estimate of how recovered each muscle group is.
 *
 * The estimate is a guide, not a measurement: how fast a muscle recovers differs between people and sessions, and nothing here can see the muscle.
 * It uses what was trained (sets, with the helping muscles counted less), how long ago, and the sleep / Body Battery / HRV of the day.
 */

import { groupOfExercise, type GroupOverrides, type KvLike, type StoredWorkout } from "./weekly-report";

export interface Condition {
  date: string;
  sleepHours: number | null;
  sleepScore: number | null;
  bodyBatteryWake: number | null;
  bodyBatteryHigh: number | null;
  bodyBatteryLow: number | null;
  hrv: number | null;
  hrvStatus: string | null;
  restingHr: number | null;
  stress: number | null;
  savedAt?: string;
}

const KEEP_DAYS = 120;
const key = (date: string): string => `recovery:${date}`;

type Json = Record<string, unknown>;

/** The first number found under a key that matches (looks inside nested objects, a few levels deep). */
function findNumber(value: unknown, re: RegExp, depth = 0): number | null {
  if (!value || typeof value !== "object" || depth > 4) return null;
  for (const [k, v] of Object.entries(value as Json)) {
    if (re.test(k) && typeof v === "number" && Number.isFinite(v)) return v;
  }
  for (const v of Object.values(value as Json)) {
    const found = Array.isArray(v) ? findNumber(v[0], re, depth + 1) : findNumber(v, re, depth + 1);
    if (found !== null) return found;
  }
  return null;
}

function findText(value: unknown, re: RegExp, depth = 0): string | null {
  if (!value || typeof value !== "object" || depth > 4) return null;
  for (const [k, v] of Object.entries(value as Json)) {
    if (re.test(k) && typeof v === "string" && v) return v;
  }
  for (const v of Object.values(value as Json)) {
    const found = Array.isArray(v) ? findText(v[0], re, depth + 1) : findText(v, re, depth + 1);
    if (found !== null) return found;
  }
  return null;
}

const round1 = (n: number | null): number | null => (n === null ? null : Math.round(n * 10) / 10);

/** Reads the short recovery data of one day (as the daily report collects it) into one row. Values that are not there stay null. */
export function extractCondition(date: string, raw: unknown): Condition {
  const r = (raw && typeof raw === "object" ? raw : {}) as Json;
  const sleep = r.sleep;
  const seconds = findNumber(sleep, /sleep.*seconds|totalsleep|sleeptimeseconds/i);
  const hours = seconds !== null ? seconds / 3600 : findNumber(sleep, /sleep.*hours|totalsleephours|^hours$/i);
  return {
    date,
    sleepHours: round1(hours),
    sleepScore: findNumber(sleep, /^(sleep)?score$/i),
    bodyBatteryWake: findNumber(r.today, /atwake|wake/i),
    bodyBatteryHigh: findNumber(r.today, /highest|bbhigh/i),
    bodyBatteryLow: findNumber(r.today, /lowest|bblow/i),
    hrv: findNumber(r.hrv, /lastnight|^avg$|average/i),
    hrvStatus: findText(r.hrv, /status/i),
    restingHr: findNumber(r.today, /resting/i),
    stress: findNumber(r.today, /^average$|stressaverage|avgstress/i),
  };
}

export const hasCondition = (c: Condition): boolean => [c.sleepHours, c.sleepScore, c.bodyBatteryWake, c.bodyBatteryHigh, c.hrv, c.restingHr].some((v) => v !== null);

export async function saveCondition(kv: KvLike, condition: Condition, now: Date): Promise<void> {
  await kv.put(key(condition.date), JSON.stringify({ ...condition, savedAt: now.toISOString() }), { expirationTtl: KEEP_DAYS * 86400 });
}

export async function loadCondition(kv: KvLike, date: string): Promise<Condition | null> {
  try {
    return JSON.parse((await kv.get(key(date))) ?? "null") as Condition | null;
  } catch {
    return null;
  }
}

/** The condition of the latest of the last few days (today first), with how old it is. */
export async function latestCondition(kv: KvLike, today: string, shift: (d: string, n: number) => string): Promise<Condition | null> {
  for (let i = 0; i < 4; i++) {
    const c = await loadCondition(kv, shift(today, -i));
    if (c && hasCondition(c)) return c;
  }
  return null;
}

// ---------------------------------------------------------------- muscle recovery estimate

/** Helping muscles: how much of a set counts for them. */
const HELPERS: Record<string, Record<string, number>> = {
  胸: { 三頭筋: 0.5, 肩: 0.4 },
  肩: { 三頭筋: 0.3 },
  背中: { 二頭筋: 0.5 },
};

export interface MuscleRecovery {
  group: string;
  lastDate: string | null;
  daysSince: number | null;
  /** Sets of the last session that hit this muscle (the helping work counted less). */
  sets: number;
  needHours: number;
  /** 0 to 100. 100 also for a muscle that was not trained in the last 10 days. */
  percent: number;
  state: "ready" | "recovering" | "fresh_work" | "untrained";
}

function dayNumber(date: string): number {
  return Math.floor(new Date(`${date}T00:00:00Z`).getTime() / 86400000);
}

export function estimateRecovery(
  workouts: StoredWorkout[],
  today: string,
  hourNow: number,
  groups: string[],
  condition: Condition | null,
  overrides: GroupOverrides = {},
): MuscleRecovery[] {
  // load per group per day
  const load = new Map<string, Map<string, number>>();
  for (const w of workouts) {
    if (w.date > today) continue;
    for (const e of w.exercises) {
      const sets = e.sets.filter((s) => typeof s.reps === "number" && s.reps > 0).length;
      if (!sets) continue;
      const primary = groupOfExercise(e.exercise, e.category, overrides);
      const add = (group: string, n: number): void => {
        const days = load.get(group) ?? new Map<string, number>();
        days.set(w.date, (days.get(w.date) ?? 0) + n);
        load.set(group, days);
      };
      add(primary, sets);
      for (const [g, f] of Object.entries(HELPERS[primary] ?? {})) add(g, sets * f);
    }
  }
  // a poor night, a low Body Battery or a low HRV slows recovery a little
  let slow = 1;
  if (condition) {
    if (condition.sleepHours !== null && condition.sleepHours < 6) slow *= 1.15;
    if (condition.bodyBatteryWake !== null && condition.bodyBatteryWake < 50) slow *= 1.1;
    if (condition.hrvStatus && /low|unbalanced/i.test(condition.hrvStatus)) slow *= 1.1;
  }
  return groups.map((group) => {
    const days = load.get(group);
    const dates = days ? [...days.keys()].sort() : [];
    const last = dates[dates.length - 1] ?? null;
    if (!last || dayNumber(today) - dayNumber(last) > 10) return { group, lastDate: last, daysSince: last ? dayNumber(today) - dayNumber(last) : null, sets: 0, needHours: 0, percent: 100, state: "untrained" as const };
    const sets = Math.round((days!.get(last) ?? 0) * 10) / 10;
    const needHours = Math.min(96, Math.max(48, 36 + 6 * sets)) * slow;
    const daysSince = dayNumber(today) - dayNumber(last);
    const hoursSince = Math.max(0, daysSince * 24 + (hourNow - 18)); // sessions are usually in the evening
    const percent = Math.min(100, Math.round((hoursSince / needHours) * 100));
    return { group, lastDate: last, daysSince, sets, needHours: Math.round(needHours), percent, state: percent >= 90 ? "ready" : percent >= 60 ? "recovering" : "fresh_work" };
  });
}
// ---- END OF recovery.ts ----