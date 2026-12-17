/**
 * Findings from the recorded workouts, worked out in code (no AI): personal records, signs that a lighter week would help, and rest times.
 * They are shown on the home screen and in the morning notice. Numbers are estimates and the text says so.
 */

import type { Condition } from "./recovery";
import { exerciseProfile, type StoredWorkout } from "./weekly-report";

type SetLike = { reps: number | null; weightKg: number | null; restSec?: number | null };

/** Estimated one-rep max (Epley) of the strongest set. */
export function bestE1rm(sets: SetLike[]): number | null {
  let best: number | null = null;
  for (const s of sets) {
    if (typeof s.reps !== "number" || s.reps <= 0 || typeof s.weightKg !== "number" || s.weightKg <= 0) continue;
    const v = s.weightKg * (1 + Math.min(s.reps, 30) / 30);
    if (best === null || v > best) best = v;
  }
  return best === null ? null : Math.round(best * 10) / 10;
}

const day = (d: string): number => Math.floor(new Date(`${d}T00:00:00Z`).getTime() / 86400000);

interface Session {
  date: string;
  e1: number;
}
function sessionsOf(workouts: StoredWorkout[]): Map<string, Session[]> {
  const map = new Map<string, Session[]>();
  for (const w of workouts) {
    for (const e of w.exercises) {
      const e1 = bestE1rm(e.sets);
      if (e1 === null) continue;
      const list = map.get(e.exercise) ?? [];
      const same = list.find((s) => s.date === w.date);
      if (same) same.e1 = Math.max(same.e1, e1);
      else list.push({ date: w.date, e1 });
      map.set(e.exercise, list);
    }
  }
  for (const list of map.values()) list.sort((a, b) => a.date.localeCompare(b.date));
  return map;
}

// ---------------------------------------------------------------- Personal records

export interface PersonalRecord {
  exercise: string;
  date: string;
  e1rm: number;
  previous: number;
}

/**
 * Exercises whose strongest set in the last `days` days beats everything before it by at least 1% (and at least 0.5 kg).
 * Needs two earlier sessions, so a new exercise does not "break a record" on its second day.
 */
export function detectRecords(workouts: StoredWorkout[], today: string, days = 3): PersonalRecord[] {
  const out: PersonalRecord[] = [];
  for (const [exercise, list] of sessionsOf(workouts)) {
    const recent = list.filter((s) => day(today) - day(s.date) >= 0 && day(today) - day(s.date) < days);
    const latest = recent[recent.length - 1];
    if (!latest) continue;
    const before = list.filter((s) => s.date < latest.date);
    if (before.length < 2) continue;
    const prev = Math.max(...before.map((s) => s.e1));
    if (latest.e1 >= prev * 1.01 && latest.e1 - prev >= 0.5) out.push({ exercise, date: latest.date, e1rm: latest.e1, previous: prev });
  }
  return out.sort((a, b) => b.e1rm / b.previous - a.e1rm / a.previous).slice(0, 5);
}

// ---------------------------------------------------------------- Lighter week

export interface DeloadCheck {
  suggest: boolean;
  stalled: string[];
  badDays: number;
  message: string | null;
}

const BAD_HRV = ["LOW", "POOR", "UNBALANCED"];

/**
 * A lighter week is suggested only when both are true: three or more exercises with no new best for three weeks or more (and trained at least
 * 4 times in 6 weeks), and the body shows strain in at least 3 of the last 5 days (HRV not balanced, or sleep under 6 hours).
 * Either alone is not enough: stalling is normal, and one bad night means nothing.
 */
export function deloadCheck(workouts: StoredWorkout[], recentConditions: Condition[], today: string): DeloadCheck {
  const stalled: string[] = [];
  for (const [exercise, list] of sessionsOf(workouts)) {
    const window = list.filter((s) => day(today) - day(s.date) <= 42);
    if (window.length < 4) continue;
    const cutoff = shiftIso(today, -21);
    const recentBest = Math.max(0, ...window.filter((s) => s.date > cutoff).map((s) => s.e1));
    const olderBest = Math.max(0, ...window.filter((s) => s.date <= cutoff).map((s) => s.e1));
    if (olderBest > 0 && recentBest <= olderBest && window.some((s) => s.date > cutoff)) stalled.push(exercise);
  }
  const bad = recentConditions.filter((c) => (c.hrvStatus && BAD_HRV.includes(c.hrvStatus.toUpperCase())) || (c.sleepHours !== null && c.sleepHours < 6));
  const badDays = bad.length;
  const suggest = stalled.length >= 3 && recentConditions.length >= 3 && badDays >= 3;
  const message = suggest
    ? `重量が伸びていない種目が${stalled.length}つ（${stalled.slice(0, 3).join("・")}${stalled.length > 3 ? "など" : ""}）あり、直近5日のうち${badDays}日は、睡眠かHRVが良くありません。来週は、セット数を2〜3割減らして、重量は保つ「軽い週」を、検討してみてください。`
    : null;
  return { suggest, stalled, badDays, message };
}

function shiftIso(d: string, n: number): string {
  return new Date((day(d) + n) * 86400000).toISOString().slice(0, 10);
}

// ---------------------------------------------------------------- Rest times

export interface RestRow {
  exercise: string;
  /** Average rest between sets, seconds. */
  averageSec: number;
  /** Average of the last 3 sessions. */
  recentSec: number;
  sessions: number;
  /** Rest that suits this kind of exercise, seconds [from, to]. */
  ideal: [number, number];
  flag: "long" | "short" | null;
}

/**
 * Rest between sets per exercise over the last 60 days (only rests of 10 s to 10 min are counted, so a break in the middle of a session is not).
 * Flags follow the research, not the person's own middle value (resting 2 min or more is good for hypertrophy, so 2 min is never "long"):
 * "long" = over 3:30 for a multi-joint lift, over 3:00 for the rest; "short" = under 1:30 for a multi-joint lift, under 0:45 for the rest.
 * Sets the watch recorded without an exercise name are left out.
 */
export function restAnalysis(workouts: StoredWorkout[], today: string): RestRow[] {
  const per = new Map<string, { date: string; avg: number }[]>();
  for (const w of workouts) {
    if (day(today) - day(w.date) > 60) continue;
    for (const e of w.exercises) {
      if (e.exercise === "unknown exercise") continue;
      const rests = e.sets.map((s) => s.restSec).filter((r): r is number => typeof r === "number" && r >= 10 && r <= 600);
      if (rests.length < 2) continue;
      const list = per.get(e.exercise) ?? [];
      list.push({ date: w.date, avg: rests.reduce((a, b) => a + b, 0) / rests.length });
      per.set(e.exercise, list);
    }
  }
  const rows: RestRow[] = [];
  for (const [exercise, list] of per) {
    list.sort((a, b) => a.date.localeCompare(b.date));
    const mean = (xs: { avg: number }[]): number => Math.round(xs.reduce((a, b) => a + b.avg, 0) / xs.length);
    rows.push({ exercise, averageSec: mean(list), recentSec: mean(list.slice(-3)), sessions: list.length, ideal: idealRest(exercise), flag: null });
  }
  for (const r of rows) r.flag = r.averageSec > r.ideal[1] * 1.25 ? "long" : r.averageSec < r.ideal[0] * 0.75 ? "short" : null;
  return rows.sort((a, b) => b.averageSec - a.averageSec);
}

/**
 * Rest that suits the kind of exercise. Multi-joint lifts: 2 to 3 min (resting 2 min or more gives more growth than about 1 min; Schoenfeld 2016, Singer 2024).
 * Single-joint and the rest: 1:30 to 2:30 (shorter is enough because less fatigue builds up). Abs and calves: 1 to 2 min.
 */
export function idealRest(name: string): [number, number] {
  const kind = exerciseProfile(name).kind;
  if (kind === "compound") return [120, 180];
  if (kind === "core") return [60, 120];
  return [90, 150];
}

export const restText = (sec: number): string => `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;

export function describeRecord(r: PersonalRecord): string {
  return `${r.exercise}：推定1RMが ${r.previous}kg → ${r.e1rm}kg`;
}
// ---- END OF insights.ts ----