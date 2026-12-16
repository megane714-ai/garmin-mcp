/**
 * Goal arithmetic done in code: is a body goal reachable in the time given, which phase fits the body now, and what to propose instead.
 *
 * The weight and the body fat goals are one goal in two forms: together they fix the lean mass (weight × (1 − fat%)). So the check works on
 * lean mass and fat mass, with rates taken from the usual ranges for a person who trains (not from a guess for one person):
 *  - fat loss of up to about 0.5% of body weight per week keeps muscle (up to 0.8% is hard; more than that loses muscle);
 *  - lean mass gain of about 0.5 kg a month is a good pace while also losing fat (1 kg a month is the best case).
 * The body fat is the high-accuracy baseline (see body-baseline.ts); it is an estimate, so the verdict is a range, not a promise.
 */

import type { Baseline } from "./body-baseline";
import type { Goal } from "./weekly-report";

export const FAT_LOSS_COMFORT = 0.005; // of body weight per week
export const FAT_LOSS_HARD = 0.008;
export const LEAN_GAIN_COMFORT_PER_WEEK = 0.5 / 4.345;
export const LEAN_GAIN_BEST_PER_WEEK = 1 / 4.345;

export type Verdict = "realistic" | "challenging" | "unrealistic";
export type Phase = "cut" | "recomp" | "build" | "maintain";

export const PHASE_LABEL: Record<Phase, string> = { cut: "減量期", recomp: "両立期", build: "増量期", maintain: "維持期" };
export const PHASE_HINT: Record<Phase, string> = {
  cut: "体脂肪を落とすことを優先。筋肉を守るため、重量はなるべく落とさず、セット数は保つ。",
  recomp: "体脂肪をゆるやかに下げながら、筋肉も増やす。重量・回数の更新を優先する。",
  build: "筋肉を増やすことを優先。体脂肪の増えすぎ（月に体重の0.5%以上）に注意する。",
  maintain: "今の体を保つ。疲労を抜き、フォームや弱点の部位を整える。",
};

export interface Assessment {
  verdict: Verdict;
  weeks: number;
  now: { weightKg: number; bodyFatPercent: number; leanKg: number; fatKg: number };
  goal: { weightKg: number; bodyFatPercent: number; leanKg: number; fatKg: number };
  /** Negative = to lose. */
  fatChangeKg: number;
  leanChangeKg: number;
  fatLossPerWeekKg: number;
  fatLossPercentOfBodyPerWeek: number;
  leanGainPerMonthKg: number;
  /** Same targets, more time. */
  endDateForSameTargets: string | null;
  /** Same date, targets that are reachable. */
  alternative: { weightKg: number; bodyFatPercent: number } | null;
  /** When the goal would lose lean mass: the same body fat and date, with the lean mass kept (and a little gained). */
  leanKeeping: { weightKg: number; bodyFatPercent: number } | null;
  lines: string[];
}

const round1 = (n: number): number => Math.round(n * 10) / 10;
const round2 = (n: number): number => Math.round(n * 100) / 100;
const dayNumber = (d: string): number => Math.floor(new Date(`${d}T00:00:00Z`).getTime() / 86400000);
const addDays = (d: string, n: number): string => new Date((dayNumber(d) + n) * 86400000).toISOString().slice(0, 10);

/** Whether the long goal's weight and body fat can be reached by its end date, from the body now. Null when there is not enough data. */
export function assessBodyGoal(body: Baseline | null, goal: Goal | null | undefined, today: string): Assessment | null {
  if (!body || body.bodyFatPercent === null || !goal || typeof goal.targetWeightKg !== "number" || typeof goal.targetBodyFatPercent !== "number") return null;
  const W = body.weightKg;
  const f = body.bodyFatPercent;
  const lean = W * (1 - f / 100);
  const fat = W - lean;
  const gW = goal.targetWeightKg;
  const gF = goal.targetBodyFatPercent;
  const gLean = gW * (1 - gF / 100);
  const gFat = gW - gLean;
  const weeks = Math.max(0.5, (dayNumber(goal.endDate) - dayNumber(today)) / 7);
  const fatChange = gFat - fat;
  const leanChange = gLean - lean;
  const lossPerWeek = Math.max(0, -fatChange) / weeks;
  const lossPct = lossPerWeek / W;
  const gainPerWeek = Math.max(0, leanChange) / weeks;
  let verdict: Verdict;
  if (lossPct <= FAT_LOSS_COMFORT && gainPerWeek <= LEAN_GAIN_COMFORT_PER_WEEK) verdict = "realistic";
  else if (lossPct <= FAT_LOSS_HARD && gainPerWeek <= LEAN_GAIN_BEST_PER_WEEK) verdict = "challenging";
  else verdict = "unrealistic";

  // same targets, the time they need at the comfortable pace
  const weeksNeeded = Math.max(lossPerWeek > 0 ? Math.max(0, -fatChange) / (FAT_LOSS_COMFORT * W) : 0, leanChange > 0 ? leanChange / LEAN_GAIN_COMFORT_PER_WEEK : 0);
  const endForSame = weeksNeeded > weeks ? addDays(today, Math.ceil(weeksNeeded * 7)) : null;
  // same date, what the comfortable pace reaches
  const reachFat = fat - Math.min(Math.max(0, -fatChange) > 0 ? Infinity : 0, FAT_LOSS_COMFORT * W * weeks);
  const comfortFat = Math.max(0, -fatChange) > 0 ? fat - FAT_LOSS_COMFORT * W * weeks : fat;
  const comfortLean = lean + Math.min(Math.max(0, leanChange), LEAN_GAIN_COMFORT_PER_WEEK * weeks) * (leanChange > 0 ? 1 : 0);
  void reachFat;
  const altW = comfortLean + Math.max(gFat, comfortFat);
  const altF = Math.max(gFat, comfortFat) / altW;
  const alternative = verdict === "realistic" ? null : { weightKg: round1(altW), bodyFatPercent: round1(altF * 100) };

  const keepGain = Math.min(1, LEAN_GAIN_COMFORT_PER_WEEK * weeks * 0.5);
  const keepW = (lean + keepGain) / (1 - gF / 100);
  const leanKeeping = leanChange < -0.5 && keepW - W > -(FAT_LOSS_COMFORT * W * weeks) ? { weightKg: round1(keepW), bodyFatPercent: gF } : null;
  const lines: string[] = [];
  lines.push(`今：体重${round1(W)}kg・体脂肪率${round1(f)}%（除脂肪${round1(lean)}kg・脂肪${round1(fat)}kg）。目標：体重${gW}kg・体脂肪率${gF}%（除脂肪${round1(gLean)}kg・脂肪${round1(gFat)}kg）。`);
  lines.push(`この目標は、脂肪${fatChange <= 0 ? `${round1(-fatChange)}kg減` : `${round1(fatChange)}kg増`}、除脂肪${leanChange >= 0 ? `${round1(leanChange)}kg増` : `${round1(-leanChange)}kg減`}を意味します（体重と体脂肪率の2つで、除脂肪量が決まります）。`);
  if (lossPerWeek > 0 || gainPerWeek > 0) lines.push(`残り${Math.round(weeks)}週間だと、${lossPerWeek > 0 ? `脂肪は週${round2(lossPerWeek)}kg（体重の${round2(lossPct * 100)}%）` : ""}${lossPerWeek > 0 && gainPerWeek > 0 ? "、" : ""}${gainPerWeek > 0 ? `除脂肪は月${round1(gainPerWeek * 4.345)}kg` : ""}のペースが必要です。`);
  lines.push(verdict === "realistic" ? "判定：現実的です。" : verdict === "challenging" ? "判定：挑戦的です。食事・睡眠・トレーニングが揃えば届く範囲です。" : "判定：この期間では厳しいです。");
  if (verdict !== "realistic") {
    if (endForSame) lines.push(`同じ目標なら、無理のないペースで、${endForSame}ごろです。`);
    if (alternative) lines.push(`この日付のままなら、体重${alternative.weightKg}kg・体脂肪率${alternative.bodyFatPercent}%が、無理のない目安です。`);
  }
  if (leanChange < -0.5) lines.push(`注意：この目標は、除脂肪量が${round1(-leanChange)}kg減る計算です。筋肉を減らさず体脂肪率${gF}%にするなら、体重${leanKeeping ? leanKeeping.weightKg : round1(lean / (1 - gF / 100))}kgが目安です。`);
  if (body.stale) lines.push("注意：高精度の測定から4か月以上たっています。測り直すと、判定が正確になります。");
  return { verdict, weeks: round1(weeks), now: { weightKg: W, bodyFatPercent: f, leanKg: round1(lean), fatKg: round1(fat) }, goal: { weightKg: gW, bodyFatPercent: gF, leanKg: round1(gLean), fatKg: round1(gFat) }, fatChangeKg: round1(fatChange), leanChangeKg: round1(leanChange), fatLossPerWeekKg: round2(lossPerWeek), fatLossPercentOfBodyPerWeek: round2(lossPct * 100), leanGainPerMonthKg: round1(gainPerWeek * 4.345), endDateForSameTargets: endForSame, alternative, leanKeeping, lines };
}

/**
 * The phase that fits the body now. The person wants to lose fat without strict dieting and gain muscle at the same time, so "recomp"
 * is the normal phase; a cut is suggested only when body fat is high (over 25%), a build when it is already low (under 10%).
 */
export function suggestPhase(body: Baseline | null, goalBodyFat?: number | null): { phase: Phase; reason: string } | null {
  if (!body || body.bodyFatPercent === null) return null;
  const f = body.bodyFatPercent;
  const to = typeof goalBodyFat === "number" ? `（目標は${goalBodyFat}%）` : "";
  if (f > 25) return { phase: "cut", reason: `体脂肪率が${f}%${to}と高いため、体脂肪を落とすことを優先します。` };
  if (f < 10) return { phase: "build", reason: `体脂肪率が${f}%${to}と低いため、筋肉を増やすことを優先できます。` };
  return { phase: "recomp", reason: `体脂肪率は${f}%${to}です。厳しい食事制限をせず、体脂肪をゆるやかに落としながら、筋肉も増やす進め方が合います。` };
}

// ---------------------------------------------------------------- Stored phase and review

export interface KvLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
}

export interface PhaseState {
  phase: Phase;
  since: string;
  reason: string;
}
const PHASE_KEY = "goal:phase";
const REVIEW_KEY = "goal:review";

export async function loadPhase(kv: KvLike): Promise<PhaseState | null> {
  try {
    const p = JSON.parse((await kv.get(PHASE_KEY)) ?? "null") as PhaseState | null;
    return p && p.phase in PHASE_LABEL ? p : null;
  } catch {
    return null;
  }
}
export async function savePhase(kv: KvLike, state: PhaseState): Promise<void> {
  await kv.put(PHASE_KEY, JSON.stringify(state), { expirationTtl: 800 * 86400 });
}

export interface ReviewRecord {
  date: string;
  lines: string[];
  verdict: Verdict | null;
  /** The newest high-accuracy measurement this review took into account. */
  hqDate: string | null;
  /** The long goal this review looked at ("kg|fat%|endDate"), so a changed goal is reviewed again. */
  goalKey?: string;
}
export async function loadReview(kv: KvLike): Promise<ReviewRecord | null> {
  try {
    return JSON.parse((await kv.get(REVIEW_KEY)) ?? "null") as ReviewRecord | null;
  } catch {
    return null;
  }
}
export async function saveReview(kv: KvLike, record: ReviewRecord): Promise<void> {
  await kv.put(REVIEW_KEY, JSON.stringify(record), { expirationTtl: 400 * 86400 });
}
// ---- END OF goal-plan.ts ----