/**
 * The last sessions of one exercise and today's target for it, so the person can see what to beat before the first set.
 * The target follows double progression: add a rep to each set up to the top of the rep range; when every set was at the top, the weight goes up
 * (that weight comes from the exercise advice) and the reps start again from the bottom.
 */

import { bestE1rm } from "./insights";
import type { ExerciseAdvice, SetEntry, StoredWorkout } from "./weekly-report";

export interface HistorySession {
  date: string;
  sets: SetEntry[];
  e1rm: number | null;
}

/** The latest `count` sessions (newest first) in which the exercise was done, from the given workouts. */
export function exerciseHistory(workouts: StoredWorkout[], exercise: string, count = 3): HistorySession[] {
  const out: HistorySession[] = [];
  for (const w of [...workouts].sort((a, b) => b.date.localeCompare(a.date))) {
    const e = w.exercises.find((x) => x.exercise === exercise);
    if (!e || !e.sets.some((s) => typeof s.reps === "number" && s.reps > 0)) continue;
    if (out.some((s) => s.date === w.date)) continue;
    out.push({ date: w.date, sets: e.sets, e1rm: bestE1rm(e.sets) });
    if (out.length >= count) break;
  }
  return out;
}

export interface TodayTarget {
  weightKg: number | null;
  reps: number[];
  text: string;
  warning: string | null;
}

/** Sets of the last session at its working weight (the heaviest weight used) with their reps. */
function workingSets(sets: SetEntry[]): { kg: number; reps: number[] } | null {
  const valid = sets.filter((s) => typeof s.reps === "number" && s.reps > 0 && typeof s.weightKg === "number" && s.weightKg > 0);
  if (!valid.length) return null;
  const kg = Math.max(...valid.map((s) => s.weightKg as number));
  return { kg, reps: valid.filter((s) => s.weightKg === kg).map((s) => s.reps as number) };
}

export function todayTarget(last: HistorySession | undefined, advice: ExerciseAdvice | undefined, repRange: [number, number]): TodayTarget | null {
  if (!last) return null;
  const w = workingSets(last.sets);
  if (!w) return null;
  const [lo, hi] = repRange;
  let warning: string | null = null;
  const firstToLast = w.reps.length >= 2 ? w.reps[w.reps.length - 1]! / w.reps[0]! : 1;
  if (w.reps.length >= 3 && firstToLast < 0.65) warning = "セットを重ねるごとに、回数が大きく落ちています。休憩を少し延ばすか、重量を少し下げると、全セットの質が保てます。";
  if (advice?.action === "increase" && advice.nextWeightKg !== null) {
    const reps = w.reps.map(() => lo);
    return { weightKg: advice.nextWeightKg, reps, text: `${advice.nextWeightKg}kg で、まず${lo}回を目標に（前回は全セット上限に届いたので、重量アップ）`, warning };
  }
  const reps = w.reps.map((r) => Math.min(hi, r + 1));
  const same = reps.every((r, i) => r === w.reps[i]);
  return { weightKg: w.kg, reps, text: same ? `${w.kg}kg で、全セット${hi}回（上限）を維持できれば、次回は重量アップ` : `${w.kg}kg で、${reps.join("・")}回（前回より、各セット＋1回）`, warning };
}
// ---- END OF history.ts ----