/**
 * Exercises that have stopped moving, with ONE next step for each (worked out in code, no AI).
 *
 * Stalled = the last three sessions or more used the same weight and none of them beat the first one in total reps.
 * The steps come in order, so the same exercise is told the next thing only when the one before did not help:
 *   1. rest 120 seconds between sets (skipped when the record shows that already) and check the sleep
 *   2. take about 10% off and build up again from the top of the rep range
 *   3. swap it for a similar exercise (after step 2 was tried, or after four weeks)
 * An exercise that is due for a weight-up, or that the person chose to hold, is not stalled.
 */
import { ladderFor, levelBelow } from "./machine-ladder";
import { MACHINE_MAX_REP_TOP, repsAt, workingWeight, type ExerciseAdvice, type SetEntry, type StoredWorkout } from "./weekly-report";

export interface Plateau {
  exercise: string;
  /** Sessions in a row without progress (3 or more). */
  sessions: number;
  weightKg: number | null;
  step: "straight" | "rest" | "lighter" | "swap" | "limit";
  /** The weight to use next, only for "lighter". */
  nextWeightKg: number | null;
  text: string;
}

export const PLATEAU_SESSIONS = 3;
const RECENT_DAYS = 21;
const WINDOW_DAYS = 60;
const SWAP_SESSIONS = 6;
const SWAP_DAYS = 28;
const LONG_REST_SEC = 115;

const day = (d: string): number => Math.floor(new Date(`${d}T00:00:00Z`).getTime() / 86400000);

interface Session {
  date: string;
  weight: number | null;
  reps: number[];
  rests: number[];
}

function sessionsByExercise(workouts: StoredWorkout[], today: string): Map<string, Session[]> {
  const raw = new Map<string, Map<string, SetEntry[]>>();
  for (const w of workouts) {
    const age = day(today) - day(w.date);
    if (age < 0 || age > WINDOW_DAYS) continue;
    for (const e of w.exercises) {
      const sets = e.sets.filter((s) => typeof s.reps === "number" && s.reps > 0);
      if (!sets.length) continue;
      const dates = raw.get(e.exercise) ?? new Map<string, SetEntry[]>();
      dates.set(w.date, [...(dates.get(w.date) ?? []), ...sets]);
      raw.set(e.exercise, dates);
    }
  }
  const out = new Map<string, Session[]>();
  for (const [exercise, dates] of raw) {
    out.set(
      exercise,
      [...dates.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([date, sets]) => {
          const weight = workingWeight(sets);
          const rests = sets.slice(0, -1).map((s) => s.restSec).filter((r): r is number => typeof r === "number" && r >= 20 && r < 600);
          return { date, weight, reps: repsAt(sets, weight), rests };
        }),
    );
  }
  return out;
}

const total = (reps: number[], n: number): number => reps.slice(0, n).reduce((a, b) => a + b, 0);

/** True when `s` did more than `base`: more reps over the sets both have, or as many with extra sets. */
function beats(s: Session, base: Session): boolean {
  const n = Math.min(s.reps.length, base.reps.length);
  const diff = total(s.reps, n) - total(base.reps, n);
  return diff > 0 || (diff === 0 && s.reps.length > base.reps.length);
}

/** The sessions since the last progress at the present weight; the first one is the mark to beat. */
function stalledRun(list: Session[]): Session[] {
  const weight = list[list.length - 1]!.weight;
  let run: Session[] = [];
  for (const s of list) {
    if (!run.length || s.weight !== weight || run[0]!.weight !== weight || beats(s, run[0]!)) run = [s];
    else run.push(s);
  }
  return run;
}

function median(values: number[]): number | null {
  if (!values.length) return null;
  return [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
}

/** About 10% lighter: a level of the machine's stack, or whole kilograms. Null when there is nothing lighter. */
function lighterWeight(exercise: string, weight: number): number | null {
  const goal = weight * 0.9;
  const ladder = ladderFor(exercise, weight);
  if (ladder) return ladder.filter((x) => x <= goal + 0.05).pop() ?? levelBelow(ladder, weight);
  const next = Math.min(Math.round(goal), Math.ceil(weight) - 1);
  return next >= 1 ? next : null;
}

export function findPlateaus(workouts: StoredWorkout[], advice: ExerciseAdvice[], today: string): Plateau[] {
  const out: Plateau[] = [];
  const sessions = sessionsByExercise(workouts, today);
  for (const a of advice) {
    if (a.action === "increase" || a.action === "hold_weight" || a.action === "machine_max") continue;
    const list = sessions.get(a.exercise);
    const last = list?.[list.length - 1];
    if (!list || !last || day(today) - day(last.date) > RECENT_DAYS) continue;
    const run = stalledRun(list);
    if (run.length < PLATEAU_SESSIONS) continue;
    const { weight } = last;
    const base = { exercise: a.exercise, sessions: run.length, weightKg: weight, nextWeightKg: null };
    const top = a.repRange[1];

    if (a.style === "restpause") {
      out.push({ ...base, step: "straight", text: "小休止で回数を足すのは最終セットだけにし、ほかのセットは続けてできた回数で終えて記録します。種目の設定も「ストレート」に変えると、伸びを判定できます。" });
      continue;
    }
    if (a.atLimit) {
      const stretch = Math.min(...last.reps) < MACHINE_MAX_REP_TOP && run.length <= PLATEAU_SESSIONS + 1;
      out.push({ ...base, step: "limit", text: stretch ? `これ以上重くできないので、全セット${MACHINE_MAX_REP_TOP}回を目標に、1回ずつ増やします。` : "これ以上重くできないので、下ろす動作に3〜4秒かけます。回数が落ちても構いません。" });
      continue;
    }
    const before = list.slice(0, list.length - run.length);
    const triedLighter = weight !== null && before.some((s, i) => s.weight !== null && s.weight < weight && before.slice(0, i).some((x) => x.weight === weight));
    const lighter = weight === null ? null : lighterWeight(a.exercise, weight);
    const restNow = median(run.flatMap((s) => s.rests));
    if (triedLighter || (run.length >= SWAP_SESSIONS && day(last.date) - day(run[0]!.date) >= SWAP_DAYS)) {
      out.push({ ...base, step: "swap", text: "同じ部位の似た種目に、4週間ほど替えます。" });
    } else if (lighter !== null && (run.length > PLATEAU_SESSIONS + 1 || (restNow !== null && restNow >= LONG_REST_SEC))) {
      out.push({ ...base, step: "lighter", nextWeightKg: lighter, text: `${lighter}kgに下げ、全セット${top}回から積み直します。` });
    } else {
      out.push({ ...base, step: "rest", text: "セット間の休憩を120秒にそろえます。睡眠が足りているかも確認します。" });
    }
  }
  return out.sort((a, b) => b.sessions - a.sessions || a.exercise.localeCompare(b.exercise, "ja"));
}

export const describePlateau = (p: Plateau): string => `停滞（${p.sessions}回続けて伸びなし）。次の一手：${p.text}`;
