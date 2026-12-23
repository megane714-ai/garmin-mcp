/**
 * Which of the person's watch plans (workouts named after a muscle group, e.g. "三頭筋") to do today.
 *
 * The person decides on the day from the time, the body and the mood, so no fixed weekly schedule is used here:
 * every plan on the watch is ranked by how recovered its muscles are, how many sets this week still lacks, and how long ago it was done.
 * Then the best plans that fit the time available are packed (at most two, as the person does at home).
 */

import { groupOfExercise, type GroupOverrides, type StoredWorkout } from "./weekly-report";

export interface PlanExercise {
  name: string;
  sets: number;
  /** The weight the latest workout used most. */
  kg: number | null;
}

export interface PlanCandidate {
  plan: string;
  /** Muscle groups that make up most of the plan. */
  groups: string[];
  sets: number;
  /** Rough length of the workout in minutes (about 2.3 minutes per set plus warm-up). */
  minutes: number;
  /** 0-100: the lowest recovery among the plan's main groups. */
  readiness: number;
  remainingSets: number;
  daysSince: number;
  gym: boolean;
  score: number;
  exercises: PlanExercise[];
  lastDate: string;
}

const MINUTES_PER_SET = 2.3;
const WARM_UP_MINUTES = 5;
const dayNumber = (d: string): number => Math.floor(new Date(`${d}T00:00:00Z`).getTime() / 86400000);
const roundTo5 = (n: number): number => Math.max(5, Math.round(n / 5) * 5);

const isWorkingSet = (s: { reps: number | null }): boolean => typeof s.reps === "number" && s.reps > 0;

function workingKg(sets: { reps: number | null; weightKg: number | null }[]): number | null {
  const counts = new Map<number, number>();
  for (const s of sets) if (isWorkingSet(s) && typeof s.weightKg === "number" && s.weightKg > 0) counts.set(s.weightKg, (counts.get(s.weightKg) ?? 0) + 1);
  let best: number | null = null;
  let n = 0;
  for (const [kg, c] of counts) if (c > n || (c === n && best !== null && kg > best)) [best, n] = [kg, c];
  return best;
}

export function candidatePlans(
  named: StoredWorkout[],
  recovery: { group: string; percent: number }[],
  progress: { group: string; remainingSets: number }[],
  today: string,
  overrides: GroupOverrides = {},
): PlanCandidate[] {
  const latestByPlan = new Map<string, StoredWorkout>();
  for (const w of named) {
    if (w.source === "manual" || w.date > today) continue;
    const old = latestByPlan.get(w.name);
    if (!old || w.date > old.date || (w.date === old.date && w.activityId > old.activityId)) latestByPlan.set(w.name, w);
  }
  const percentOf = new Map(recovery.map((r) => [r.group, r.percent]));
  const remainOf = new Map(progress.map((g) => [g.group, g.remainingSets]));
  const out: PlanCandidate[] = [];
  for (const [plan, w] of latestByPlan) {
    const exercises: PlanExercise[] = [];
    const perGroup = new Map<string, number>();
    for (const e of w.exercises) {
      const sets = e.sets.filter(isWorkingSet);
      if (!sets.length) continue;
      exercises.push({ name: e.exercise, sets: sets.length, kg: workingKg(e.sets) });
      const g = groupOfExercise(e.exercise, e.category, overrides);
      perGroup.set(g, (perGroup.get(g) ?? 0) + sets.length);
    }
    const total = [...perGroup.values()].reduce((a, b) => a + b, 0);
    if (!total) continue; // stretching and the like
    const groups = [...perGroup.entries()].filter(([g, n]) => g !== "その他" && n / total >= 0.3).sort((a, b) => b[1] - a[1]).map(([g]) => g);
    const main = groups.length ? groups : [...perGroup.keys()];
    const readiness = Math.min(...main.map((g) => percentOf.get(g) ?? 100));
    const remainingSets = main.reduce((n, g) => n + (remainOf.get(g) ?? 0), 0);
    const daysSince = Math.max(0, dayNumber(today) - dayNumber(w.date));
    const gym = w.venue === "gym" || /体育館|ジム/.test(plan);
    const score = readiness * 0.5 + Math.min(100, remainingSets * 8) * 0.35 + Math.min(100, daysSince * 12) * 0.15;
    out.push({ plan, groups: main, sets: total, minutes: roundTo5(WARM_UP_MINUTES + total * MINUTES_PER_SET), readiness, remainingSets, daysSince, gym, score: Math.round(score), exercises, lastDate: w.date });
  }
  return out.sort((a, b) => b.score - a.score);
}

/** Plans that are recovered enough, best first. */
export const READY_PERCENT = 60;

/** The pairs the person usually trains together. */
const PARTNERS: Record<string, string[]> = { 胸: ["三頭筋"], 三頭筋: ["胸"], 背中: ["二頭筋", "前腕"], 二頭筋: ["背中"], 前腕: ["背中"] };
const BIG_GROUPS = ["胸", "背中", "脚"];
const NEXT_TO_GYM_MINUTES = 40;

export interface GymContext {
  /** A gym workout was done yesterday. */
  yesterday: boolean;
  /** Tomorrow is probably a gym day (the weekday of most recent gym workouts, or the week's declared gym days when there is no history). */
  tomorrow: boolean;
}

export const isGymWorkout = (w: StoredWorkout): boolean => w.source !== "manual" && (w.venue === "gym" || /体育館|ジム/.test(w.name));
const weekdayOf = (d: string): number => new Date(`${d}T00:00:00Z`).getUTCDay();

/** `declaredTomorrow`: what the person's own plan says about tomorrow (true/false), or null when it says nothing; it wins over the habit. */
export function gymContext(named: StoredWorkout[], today: string, declaredGymDays: number[] | null = null, declaredTomorrow: boolean | null = null): GymContext {
  const gymDates = [...new Set(named.filter(isGymWorkout).map((w) => w.date))];
  const day = (n: number): string => new Date((dayNumber(today) + n) * 86400000).toISOString().slice(0, 10);
  const yesterday = gymDates.includes(day(-1));
  const tomorrowDay = weekdayOf(day(1));
  const recent = gymDates.filter((d) => d <= today && dayNumber(today) - dayNumber(d) <= 56);
  const tomorrow = declaredTomorrow !== null ? declaredTomorrow : recent.length >= 2 ? recent.filter((d) => weekdayOf(d) === tomorrowDay).length >= 2 : !!declaredGymDays?.includes(tomorrowDay);
  return { yesterday, tomorrow };
}

/** Whether today is a gym day: declared for this week, or (when there are enough gym sessions on record) the same weekday as at least 2 of the gym sessions in the last 8 weeks. */
export function isGymDayToday(named: StoredWorkout[], today: string, declaredGymDays: number[] | null = null, declaredToday: boolean | null = null): boolean {
  if (declaredToday !== null) return declaredToday; // the person's own plan wins over the habit (the gym day may have been moved)
  const todayDay = weekdayOf(today);
  if (declaredGymDays?.includes(todayDay)) return true;
  const gymDates = [...new Set(named.filter(isGymWorkout).map((w) => w.date))].filter((d) => d < today && dayNumber(today) - dayNumber(d) <= 56);
  return gymDates.length >= 2 && gymDates.filter((d) => weekdayOf(d) === todayDay).length >= 2;
}

export interface TodayPick {
  picked: PlanCandidate[];
  /** Plans left out because they are next to a gym day. */
  skippedForGym: string[];
  /** The time actually used (shorter next to a gym day). */
  minutes: number;
  note: string;
}

/**
 * The best plans that fit the time: at most two, never two for the same muscle group, and the usual pairs (chest + triceps, back + biceps) together.
 * The day before or after a gym workout is a rest day or a short shoulders / arms / abs day: chest, back and legs are left out.
 */
export function packForTime(candidates: PlanCandidate[], minutes: number, gym: GymContext = { yesterday: false, tomorrow: false }, max = 2): TodayPick {
  const nextToGym = gym.yesterday || gym.tomorrow;
  const usable = nextToGym ? Math.min(minutes, NEXT_TO_GYM_MINUTES) : minutes;
  const skippedForGym: string[] = [];
  const pool = candidates.filter((c) => {
    if (nextToGym && !c.gym && c.groups.some((g) => BIG_GROUPS.includes(g))) {
      if (c.readiness >= READY_PERCENT) skippedForGym.push(c.plan);
      return false;
    }
    if (nextToGym && c.gym) return false; // never two gym-sized days in a row
    return true;
  });
  const chosen: PlanCandidate[] = [];
  let left = usable;
  const fits = (c: PlanCandidate): boolean => !chosen.includes(c) && !(c.gym && chosen.length) && !chosen.some((x) => x.gym) && c.readiness >= READY_PERCENT && c.minutes <= left && !chosen.some((x) => x.groups.some((g) => c.groups.includes(g)));
  for (const c of pool) {
    if (chosen.length >= max) break;
    if (!fits(c)) continue;
    chosen.push(c);
    left -= c.minutes;
    if (c.gym) break; // a gym workout is a whole session by itself
    if (chosen.length < max) {
      const partner = pool.find((x) => fits(x) && x.groups.some((g) => c.groups.some((h) => PARTNERS[h]?.includes(g))));
      if (partner) {
        chosen.push(partner);
        left -= partner.minutes;
      }
    }
  }
  const note = gym.yesterday ? "昨日がジムなので、今日は休養か、肩・腕・腹を短めにします。" : gym.tomorrow ? "明日がジムの見込みなので、今日は休養か、肩・腕・腹を短めにします。" : "";
  return { picked: chosen, skippedForGym, minutes: usable, note };
}
// ---- END OF today-plan.ts ----
