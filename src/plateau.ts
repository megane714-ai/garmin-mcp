/**
 * Exercises that have stopped moving, with ONE next step for each (worked out in code, no AI).
 *
 * No progress = none of the sessions at the present weight beat the first of them in total reps.
 * Reps go up and down by one or two from day to day, so a few sessions prove little: a person who is getting stronger by 1% a week
 * often has three sessions without a new best. How long to wait therefore depends on what the step costs.
 *   - After 3 sessions, only what cannot hurt: rest-pause sets are counted straight; sets that always stop at the same number go on in
 *     the last set (nothing shows that it was the limit); a machine at the end of its stack gets more reps.
 *   - After 4 sessions and 3 weeks: rest 120 seconds and check the sleep.
 *   - After 6 weeks, or when a lighter weight was tried already (the weight-up rule asks for that by itself when the reps are too low): a similar exercise.
 * An exercise that is due for a weight-up, or that the person chose to hold, is not stalled.
 */
import { MACHINE_MAX_REP_TOP, comparableSince, repsAt, workingWeight, type ExerciseAdvice, type ExerciseSettings, type SetEntry, type StoredWorkout } from "./weekly-report";

export interface Plateau {
  exercise: string;
  /** Sessions in a row without progress (3 or more). */
  sessions: number;
  weightKg: number | null;
  step: "straight" | "push" | "rest" | "swap" | "limit";
  text: string;
}

export const PLATEAU_SESSIONS = 3;
const RECENT_DAYS = 21;
const WINDOW_DAYS = 60;
const STALL_SESSIONS = 4;
const REST_DAYS = 21;
const SWAP_DAYS = 42;

const day = (d: string): number => Math.floor(new Date(`${d}T00:00:00Z`).getTime() / 86400000);

interface Session {
  date: string;
  weight: number | null;
  reps: number[];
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
          return { date, weight, reps: repsAt(sets, weight) };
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

export function findPlateaus(workouts: StoredWorkout[], advice: ExerciseAdvice[], today: string, settings: ExerciseSettings = {}): Plateau[] {
  const out: Plateau[] = [];
  const sessions = sessionsByExercise(workouts, today);
  for (const a of advice) {
    if (a.action === "increase" || a.action === "hold_weight" || a.action === "machine_max") continue;
    const since = comparableSince(settings[a.exercise]);
    const list = sessions.get(a.exercise)?.filter((s) => s.date >= since);
    const last = list?.[list.length - 1];
    if (!list || !last || day(today) - day(last.date) > RECENT_DAYS) continue;
    const run = stalledRun(list);
    if (run.length < PLATEAU_SESSIONS) continue;
    const { weight } = last;
    const base = { exercise: a.exercise, sessions: run.length, weightKg: weight };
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
    // The same number in every set, session after session, is a number the person stops at, not a limit: going lighter would be the wrong way
    if (last.reps.length >= 2 && run.slice(-2).every((s) => s.reps.length >= 2 && s.reps.every((x) => x === last.reps[0]))) {
      out.push({ ...base, step: "push", text: `毎回、全セット${last.reps[0]}回で止めています。時計が「規定回数」の設定なら「${Math.min(a.repRange[0], last.reps[0]!)}回以上」に変え、次は最終セットだけ、フォームを保てる限界近くまで続け、できた回数を記録します。` });
      continue;
    }
    const span = day(last.date) - day(run[0]!.date);
    if (run.length < STALL_SESSIONS || span < REST_DAYS) continue;
    const before = list.slice(0, list.length - run.length);
    const triedLighter = weight !== null && before.some((s, i) => s.weight !== null && s.weight < weight && before.slice(0, i).some((x) => x.weight === weight));
    if (triedLighter || span >= SWAP_DAYS) {
      out.push({ ...base, step: "swap", text: "同じ部位の似た種目に、4週間ほど替えます。" });
    } else {
      out.push({ ...base, step: "rest", text: "セット間の休憩を120秒にそろえます。睡眠が足りているかも確認します。" });
    }
  }
  return out.sort((a, b) => b.sessions - a.sessions || a.exercise.localeCompare(b.exercise, "ja"));
}

export const describePlateau = (p: Plateau): string => `${p.sessions}回続けて伸びなし。次の一手：${p.text}`;
