/**
 * Questions about exercises (rest-pause, machine limit, end of a weight hold) and their answers.
 * Shared by the Telegram bot and the app screen, so a question can be answered in either place.
 */

import { ladderFor } from "./machine-ladder";
import {
  adviseExercises,
  loadExerciseSettings,
  detectWarmups,
  loadWorkoutsNamedAll,
  stripWarmups,
  saveExerciseSettings,
  shiftDate,
  type ExerciseAdvice,
  type ExerciseSettings,
  type KvLike,
} from "./weekly-report";

export const HOLD_DAYS = 28;

export interface ExerciseState {
  advice: ExerciseAdvice[];
  settings: ExerciseSettings;
  machineLike: Set<string>;
  /** Exercises whose latest session starts with rising light sets that look like warm-ups. */
  warmups: Map<string, { count: number; weights: number[] }>;
}

export async function exerciseState(kv: KvLike, today: string): Promise<ExerciseState> {
  // 8 weeks are read so that the weight-up rule can see the sessions before the last one; only exercises done in the last 3 weeks are asked about
  const all = await loadWorkoutsNamedAll(kv, shiftDate(today, -56));
  const settings = await loadExerciseSettings(kv);
  const workouts = stripWarmups(all, settings);
  const warmups = new Map<string, { count: number; weights: number[] }>();
  for (const w of [...all].sort((a, b) => a.date.localeCompare(b.date))) {
    for (const e of w.exercises) {
      const count = detectWarmups(e.sets);
      if (count) warmups.set(e.exercise, { count, weights: e.sets.filter((s) => typeof s.reps === "number" && s.reps > 0 && typeof s.weightKg === "number" && s.weightKg > 0).slice(0, count).map((s) => s.weightKg as number) });
      else warmups.delete(e.exercise);
    }
  }
  const machineLike = new Set<string>();
  for (const w of workouts) if (w.source === "manual" || w.venue === "gym") for (const e of w.exercises) machineLike.add(e.exercise);
  return { advice: adviseExercises(workouts, settings, today).filter((a) => a.lastDate >= shiftDate(today, -21)), settings, machineLike, warmups };
}

export type QuestionKind = "wu" | "rp" | "mx" | "hd";

/** Which question (if any) the exercise needs now: rest-pause first; then, for a machine that is about to get a weight-up, whether it can go heavier. */
export function questionFor(a: ExerciseAdvice, state: ExerciseState, today: string): QuestionKind | null {
  const setting = state.settings[a.exercise] ?? {};
  // rest-pause is asked about for every recent exercise (the personal recovery analysis needs the answer), the other questions only for the last week
  if (a.lastDate < shiftDate(today, -7)) return !setting.rpAsked && setting.style === undefined ? "rp" : null;
  if (state.warmups.has(a.exercise) && !setting.wuAsked && setting.warmupSets === undefined) return "wu";
  if (setting.holdUntil && setting.holdUntil < today && a.action === "increase") return "hd"; // the hold period is over and the weight-up is due
  if (!setting.rpAsked && setting.style === undefined) return "rp";
  if (a.action === "increase" && state.machineLike.has(a.exercise) && a.currentWeightKg !== null && setting.maxWeightKg === undefined && ladderFor(a.exercise, a.currentWeightKg) === null && (setting.maxCheckedKg ?? 0) < a.currentWeightKg) return "mx";
  return null;
}

export interface Question {
  exercise: string;
  kind: QuestionKind;
  text: string;
  options: { label: string; value: string }[];
}

export function describeQuestion(a: ExerciseAdvice, kind: QuestionKind, state?: ExerciseState): Question {
  if (kind === "wu") {
    const w = state?.warmups.get(a.exercise);
    const list = w ? w.weights.map((kg) => `${kg}kg`).join("→") : "";
    return { exercise: a.exercise, kind, text: `「${a.exercise}」の最初の${w?.count ?? 2}セット（${list}）は、ウォームアップですか？\nウォームアップは、重量アップの提案やセット数の集計から、除きます（毎回の本数は、自動で見分けます）。`, options: [{ label: "はい、ウォームアップ", value: "1" }, { label: "いいえ、全部本番セット", value: "0" }] };
  }
  if (kind === "hd") {
    return { exercise: a.exercise, kind, text: `「${a.exercise}」の、重量の据え置き期間が終わりました（${a.currentWeightKg}kg、全セット${a.repRange[1]}回）。\n重量を上げてよいですか？`, options: [{ label: "上げる", value: "0" }, { label: "もう4週間据え置く", value: "1" }] };
  }
  if (kind === "rp") {
    return {
      exercise: a.exercise,
      kind,
      text: `「${a.exercise}」（${a.lastDate.slice(5).replace("-", "/")}：${a.lastSets}）\nレストポーズ（短い小休止を挟んで、続けて回数を重ねること）を使いましたか？\n使う種目は、重量アップを提案しません。`,
      options: [{ label: "使った", value: "1" }, { label: "使っていない", value: "0" }, { label: "ストレートだが、重量は据え置く", value: "2" }],
    };
  }
  return { exercise: a.exercise, kind, text: `「${a.exercise}」は、${a.currentWeightKg}kgで全セットが上限の${a.repRange[1]}回に届きました。\nこのまま重量アップを提案する前に確認します。マシンの重量は、まだ上げられますか？`, options: [{ label: "まだ上げられる", value: "0" }, { label: `上限です（${a.currentWeightKg}kg）`, value: "1" }] };
}

/** Every question waiting for an answer, newest exercise first. */
export async function pendingQuestions(kv: KvLike, today: string): Promise<Question[]> {
  const state = await exerciseState(kv, today);
  const out: Question[] = [];
  for (const a of [...state.advice].sort((x, y) => y.lastDate.localeCompare(x.lastDate))) {
    const kind = questionFor(a, state, today);
    if (kind) out.push(describeQuestion(a, kind, state));
  }
  return out;
}

/** Saves an answer. Returns the confirmation text, or null when the exercise or the weight is not known. */
export async function applyAnswer(kv: KvLike, today: string, exercise: string, kind: string, value: string): Promise<string | null> {
  const state = await exerciseState(kv, today);
  const advice = state.advice.find((a) => a.exercise === exercise);
  const name = exercise;
  const current = { ...(state.settings[name] ?? {}) };
  let done: string;
  if (kind === "wu") {
    current.wuAsked = true;
    if (value === "0") current.warmupSets = 0;
    else delete current.warmupSets;
    done = value === "0" ? `✅「${name}」は、全セットを本番セットとして扱います。` : `✅「${name}」は、最初の軽いセットをウォームアップとして除きます。`;
  } else if (kind === "rp") {
    current.rpAsked = true;
    delete current.style;
    if (value === "1") current.style = "restpause";
    if (value === "2") current.holdUntil = shiftDate(today, HOLD_DAYS);
    done =
      value === "1"
        ? `✅「${name}」は、レストポーズ使用として記録しました。重量アップは提案しません。`
        : value === "2"
          ? `✅「${name}」は、ストレートセットのまま、${current.holdUntil}まで重量を据え置きます。期限が来たら、もう一度聞きます。`
          : `✅「${name}」は、ストレートセットとして記録しました。`;
  } else if (kind === "hd") {
    if (value === "1") {
      current.holdUntil = shiftDate(today, HOLD_DAYS);
      done = `✅「${name}」は、${current.holdUntil}まで、重量を据え置きます。`;
    } else {
      delete current.holdUntil;
      done = `✅「${name}」の据え置きを解除しました。条件を満たせば、重量アップを提案します。`;
    }
  } else if (kind === "sw") {
    // switch a rest-pause exercise (set earlier) to "straight sets, weight held"
    delete current.style;
    current.rpAsked = true;
    current.holdUntil = shiftDate(today, HOLD_DAYS);
    done = `✅「${name}」を、ストレートセットで、${current.holdUntil}まで重量を据え置く設定に切り替えました。`;
  } else if (kind === "mx") {
    const weight = advice?.currentWeightKg ?? null;
    if (weight === null) return null;
    if (value === "1") {
      current.maxWeightKg = weight;
      done = `✅「${name}」は、${weight}kgをマシンの上限として記録しました。この重量では、重量アップを提案しません。`;
    } else {
      current.maxCheckedKg = weight;
      done = `✅「${name}」は、まだ上げられる、として記録しました。${weight}kgより重くなるまで、確認しません。`;
    }
  } else return null;
  await saveExerciseSettings(kv, { ...state.settings, [name]: current });
  return done;
}
// ---- END OF questions.ts ----
