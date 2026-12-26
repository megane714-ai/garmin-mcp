/**
 * The last sessions of one exercise and today's target for it, so the person can see what to beat before the first set.
 * The target follows double progression: add a rep to each set up to the top of the rep range; when every set was at the top, the weight goes up
 * (that weight comes from the exercise advice) and the reps start again from the bottom.
 */

import { bestE1rm } from "./insights";
import { MACHINE_MAX_REP_TOP, type ExerciseAdvice, type SetEntry, type StoredWorkout } from "./weekly-report";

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
    return { weightKg: advice.nextWeightKg, reps, text: `${advice.nextWeightKg}kg で、まず${lo}回以上を目標に（重量アップの条件に届いたため）`, warning };
  }
  const reps = w.reps.map((r) => (r >= hi ? r : r + 1)); // never fewer than last time
  const same = reps.every((r, i) => r === w.reps[i]);
  const remaining = w.reps.reduce((sum, r) => sum + Math.max(0, hi - r), 0);
  return { weightKg: w.kg, reps, text: same ? `${w.kg}kg で、全セット${hi}回（上限）を維持できれば、次回は重量アップ` : `${w.kg}kg。合格＝前回と同じ（${w.reps.join("・")}回）／挑戦＝上限に届いていないセットを、どこか1つでも＋1回（全部なら${reps.join("・")}回）。全セット${hi}回まで、あと合計${remaining}回`, warning };
}
/**
 * The number for the watch's "N reps or more" setting. A fixed count ends the set at that number, so nothing shows how many were possible;
 * with a lower limit the real reps are recorded. The limit is the lower end of the range; on a machine that cannot get heavier, where the
 * range is left behind, it is what every set reached last time.
 */
export function watchRepFloor(advice: ExerciseAdvice | undefined, repRange: [number, number], sets: { reps: number | null }[]): number {
  if (!advice?.atLimit) return repRange[0];
  const reps = sets.map((s) => s.reps).filter((r): r is number => typeof r === "number" && r > 0);
  return reps.length ? Math.min(MACHINE_MAX_REP_TOP, Math.max(repRange[0], Math.min(...reps))) : repRange[0];
}

export interface MissedExercise {
  exercise: string;
  /** "none" = not done at all; "fewer" = done with fewer sets than usual. */
  kind: "none" | "fewer";
  lastDate: string | null;
  usualSets: number;
  doneSets: number;
  /** True when it is part of the usual routine (done in at least 2 of the 3 sessions before); false = done only now and then. */
  regular: boolean;
}

const validSets = (sets: SetEntry[]): number => sets.filter((s) => typeof s.reps === "number" && s.reps > 0).length;

/**
 * Exercises of one workout that the latest session left out (done in at least 2 of the 3 sessions before it) or did with fewer sets than usual.
 * `sessions` is newest first. The watch only records what was done, so a skipped exercise is simply missing from the record; it is found this way.
 */
export function missedExercises(sessions: StoredWorkout[]): MissedExercise[] {
  const latest = sessions[0];
  if (!latest || sessions.length < 2) return [];
  // Look back over 6 sessions so that an exercise done only now and then (leg raises once a month, say) is still found.
  const before = sessions.slice(1, 7);
  const recent3 = before.slice(0, 3);
  const names = new Set<string>();
  for (const w of before) for (const e of w.exercises) if (validSets(e.sets) > 0) names.add(e.exercise);
  const out: MissedExercise[] = [];
  for (const name of names) {
    const past = before.map((w) => ({ date: w.date, sets: validSets(w.exercises.find((e) => e.exercise === name)?.sets ?? []) })).filter((p) => p.sets > 0);
    if (!past.length) continue;
    const regular = recent3.filter((w) => validSets(w.exercises.find((e) => e.exercise === name)?.sets ?? []) > 0).length >= 2;
    const usual = Math.round([...past].map((p) => p.sets).sort((a, b) => a - b)[Math.floor(past.length / 2)]!);
    const done = validSets(latest.exercises.find((e) => e.exercise === name)?.sets ?? []);
    if (done === 0) out.push({ exercise: name, kind: "none", lastDate: past[0]!.date, usualSets: usual, doneSets: 0, regular });
    else if (regular && done < usual) out.push({ exercise: name, kind: "fewer", lastDate: latest.date, usualSets: usual, doneSets: done, regular });
  }
  return out.sort((x, y) => Number(y.regular) - Number(x.regular));
}

export function describeMissed(m: MissedExercise): string {
  return m.kind === "none" ? `${m.exercise}：${m.regular ? "前回は未実施" : "ときどき実施"}（最後に実施：${m.lastDate?.slice(5).replace("-", "/")}）` : `${m.exercise}：前回は${m.doneSets}セット（いつもは${m.usualSets}セット）`;
}
// ---- END OF history.ts ----