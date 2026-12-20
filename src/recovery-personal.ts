/**
 * Personal recovery times, worked out from the person's own records (no AI).
 *
 * For each muscle group, every pair of consecutive sessions gives a gap (days) and the change of the estimated 1RM of the exercises
 * that were done in both. If the standard recovery time is right, sessions that came earlier than it should show a drop against
 * sessions that came after it. If they do not, the muscle recovers faster than the standard assumes; if even the rested sessions
 * drop, it recovers slower. The factor moves only a little (0.8 to 1.2), and only as far as the number of pairs supports.
 * It is a tendency from noisy data (sleep, progress and so on also change the numbers), so it is shown with its basis.
 *
 * Only sessions that were demanding count: a muscle trained every day with weights it can lift easily shows no drop, and that must
 * not be read as fast recovery. A session counts as demanding when most of its exercises either lost reps from set to set (a sign
 * of working close to the limit) or set a new best estimated 1RM. Sessions that are mostly neither are reported as "light".
 *
 * Rest-pause changes how the sets must be read: the reps of the later mini-sets say nothing about the load, and the set is taken to
 * the limit by design. So for an exercise marked as rest-pause only the first set gives the estimated 1RM, and its sessions count as
 * demanding. An exercise whose rest-pause use was never confirmed (no answer saved) is left out entirely, because its sets cannot be
 * read safely; the screen lists such exercises so that they get answered.
 */

import { bestE1rm } from "./insights";
import { baseNeedHours } from "./recovery";
import { groupOfExercise, type ExerciseSettings, type GroupOverrides, type StoredWorkout } from "./weekly-report";

export interface PersonalRecovery {
  group: string;
  /** Pairs of consecutive sessions that could be compared. */
  pairs: number;
  /** Pairs that came earlier than the standard time, and the mean change of the 1RM (a fraction, 0.02 = +2%). */
  early: { n: number; mean: number };
  rested: { n: number; mean: number };
  /** 1 = standard. Applied to the recovery time. */
  factor: number;
  status: "adjusted" | "standard" | "insufficient";
  /** A typical session's sets, for showing hours. */
  typicalSets: number;
  /** Most sessions were not demanding (same reps in every set, no new bests): the weight may be too light to be a stimulus. */
  light: boolean;
  /** Sessions looked at for that. */
  sessions: number;
  /** Exercises of this group left out because rest-pause use was not confirmed yet. */
  unconfirmed: string[];
}

const MIN_EACH = 5;
const day = (d: string): number => Math.floor(new Date(`${d}T00:00:00Z`).getTime() / 86400000);
const mean = (xs: number[]): number => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const median = (xs: number[]): number => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
};

interface Session {
  date: string;
  sets: number;
  e1: Map<string, number>;
  /** Demanding enough to tell anything about recovery. */
  hard: boolean;
}

function sessionsOfGroup(workouts: StoredWorkout[], group: string, overrides: GroupOverrides, settings?: ExerciseSettings): { sessions: Session[]; unconfirmed: string[] } {
  const unconfirmed = new Set<string>();
  const byDate = new Map<string, Session>();
  const effort = new Map<string, { hard: number; all: number }>();
  const best = new Map<string, number>();
  for (const w of [...workouts].sort((a, b) => a.date.localeCompare(b.date))) {
    for (const e of w.exercises) {
      if (groupOfExercise(e.exercise, e.category, overrides) !== group) continue;
      const sets = e.sets.filter((s) => typeof s.reps === "number" && s.reps > 0).length;
      if (!sets) continue;
      const cfg = settings?.[e.exercise];
      if (settings && cfg?.style === undefined && !cfg?.rpAsked) {
        unconfirmed.add(e.exercise);
        continue;
      }
      const restPause = cfg?.style === "restpause";
      const cur = byDate.get(w.date) ?? { date: w.date, sets: 0, e1: new Map<string, number>(), hard: false };
      cur.sets += sets;
      const e1 = bestE1rm(restPause ? e.sets.slice(0, 1) : e.sets);
      if (e1 !== null) cur.e1.set(e.exercise, Math.max(cur.e1.get(e.exercise) ?? 0, e1));
      if (restPause) {
        const eff = effort.get(w.date) ?? { hard: 0, all: 0 };
        eff.all += 1;
        eff.hard += 1; // taken to the limit by design
        effort.set(w.date, eff);
      } else if (sets >= 2) {
        const reps = e.sets.map((s) => s.reps).filter((r): r is number => typeof r === "number" && r > 0);
        const lost = reps.length >= 2 && Math.max(...reps) - Math.min(...reps) >= 2;
        const prev = best.get(e.exercise);
        const newBest = e1 !== null && prev !== undefined && e1 > prev * 1.005;
        if (e1 !== null) best.set(e.exercise, Math.max(prev ?? 0, e1));
        const eff = effort.get(w.date) ?? { hard: 0, all: 0 };
        eff.all += 1;
        if (lost || newBest) eff.hard += 1;
        effort.set(w.date, eff);
      }
      byDate.set(w.date, cur);
    }
  }
  for (const s of byDate.values()) {
    const eff = effort.get(s.date);
    s.hard = !!eff && eff.all > 0 && eff.hard / eff.all >= 0.5;
  }
  return { sessions: [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date)), unconfirmed: [...unconfirmed] };
}

export function analyzeRecovery(workouts: StoredWorkout[], groups: string[], overrides: GroupOverrides, today: string, settings?: ExerciseSettings): PersonalRecovery[] {
  return groups.map((group) => {
    const { sessions, unconfirmed } = sessionsOfGroup(workouts.filter((w) => w.date <= today), group, overrides, settings);
    const early: number[] = [];
    const rested: number[] = [];
    for (let i = 1; i < sessions.length; i++) {
      const a = sessions[i - 1]!;
      const b = sessions[i]!;
      const gapDays = day(b.date) - day(a.date);
      if (a.sets < 3 || gapDays < 1 || gapDays > 10 || !b.hard) continue; // an easy session says nothing about recovery
      const changes: number[] = [];
      for (const [name, e1a] of a.e1) {
        const e1b = b.e1.get(name);
        if (e1b !== undefined && e1a > 0) changes.push(Math.max(-0.25, Math.min(0.25, e1b / e1a - 1)));
      }
      if (!changes.length) continue;
      const change = mean(changes);
      (gapDays * 24 < baseNeedHours(group, a.sets) * 0.9 ? early : rested).push(change);
    }
    const typicalSets = Math.round(median(sessions.map((s) => s.sets)));
    const light = sessions.length >= 6 && sessions.filter((s) => s.hard).length / sessions.length < 0.3;
    const base = { group, pairs: early.length + rested.length, early: { n: early.length, mean: mean(early) }, rested: { n: rested.length, mean: mean(rested) }, typicalSets, light, sessions: sessions.length, unconfirmed };
    let factor = 1;
    if (rested.length >= 6 && mean(rested) <= -0.03) {
      // even the rested sessions drop: the muscle needs longer
      factor = 1 + 0.15 * Math.min(1, rested.length / 12);
    } else if (early.length >= MIN_EACH && rested.length >= MIN_EACH) {
      const diff = mean(early) - mean(rested);
      const weight = Math.min(1, (early.length + rested.length) / 24);
      // the standard expects the early sessions to drop; if they do not, the muscle recovers faster
      if (diff >= 0) factor = 1 - 0.2 * weight;
      else if (diff >= -0.015) factor = 1 - 0.1 * weight;
    } else {
      return { ...base, factor: 1, status: "insufficient" as const };
    }
    factor = Math.round(Math.max(0.8, Math.min(1.2, factor)) * 100) / 100;
    return { ...base, factor, status: factor === 1 ? ("standard" as const) : ("adjusted" as const) };
  });
}

/** The factors as a map, for estimateRecovery. */
export const factorsOf = (list: PersonalRecovery[]): Record<string, number> => Object.fromEntries(list.map((p) => [p.group, p.factor]));
// ---- END OF recovery-personal.ts ----
