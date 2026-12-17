/**
 * The middle goal as a checkpoint on the way to the long goal, worked out in code (no AI), and judged against what was actually measured.
 *
 * - The body part: the weight and body fat the long goal's straight-line path reaches in 12 weeks (fat goes down steadily; lean mass is never planned to go down).
 * - The strength part: the weakest muscle group's strength level (see strength-level.ts) goes up by half a step.
 * - The habit part: the number of training days per week.
 * Every week the actual numbers are compared with where the path should be by now.
 * The long goal gets its own pace check: the actual fat loss per week since the goal was first seen, and when the goal would be reached at that pace.
 */

import { assessBodyGoal, type Assessment } from "./goal-plan";
import type { Baseline } from "./body-baseline";
import type { Goal } from "./weekly-report";
import type { GroupLevel } from "./strength-level";

export interface KvLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
}

const round1 = (n: number): number => Math.round(n * 10) / 10;
const round2 = (n: number): number => Math.round(n * 100) / 100;
const dayNumber = (d: string): number => Math.floor(new Date(`${d}T00:00:00Z`).getTime() / 86400000);
const addDays = (d: string, n: number): string => new Date((dayNumber(d) + n) * 86400000).toISOString().slice(0, 10);
const weeksBetween = (a: string, b: string): number => (dayNumber(b) - dayNumber(a)) / 7;
const md = (d: string): string => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;

export interface BodyPoint {
  weightKg: number;
  bodyFatPercent: number;
  fatKg: number;
  leanKg: number;
}

export interface MidState {
  /** Identifies the goal this state belongs to (its start and end dates). */
  key: string;
  startDate: string;
  endDate: string;
  start: BodyPoint;
  checkpoint: BodyPoint;
  weakGroup: string | null;
  weakStartScore: number | null;
  weakTargetScore: number | null;
  sessionsPerWeek: number;
}

export const midKey = (g: { startDate: string; endDate: string }): string => `${g.startDate}|${g.endDate}`;

const pointOf = (weightKg: number, fatKg: number): BodyPoint => ({ weightKg: round1(weightKg), bodyFatPercent: round1((fatKg / weightKg) * 100), fatKg: round1(fatKg), leanKg: round1(weightKg - fatKg) });

export async function loadMidState(kv: KvLike): Promise<MidState | null> {
  try {
    const v = JSON.parse((await kv.get("goal:mid-state")) ?? "null") as MidState | null;
    return v && typeof v.key === "string" && v.start && v.checkpoint ? v : null;
  } catch {
    return null;
  }
}

export async function saveMidState(kv: KvLike, state: MidState): Promise<void> {
  await kv.put("goal:mid-state", JSON.stringify(state));
}

export interface DerivedMid {
  goal: Goal;
  state: MidState;
}

/**
 * The 12-week checkpoint on the straight line from the body now to the long goal. Null when the long goal has no weight and body fat, or there is no body record.
 */
export function deriveMid(baseline: Baseline | null, long: Goal | null | undefined, levels: GroupLevel[], today: string, sessionsPerWeek: number, weeks = 12, actualFatPerWeekKg: number | null = null): DerivedMid | null {
  const a: Assessment | null = assessBodyGoal(baseline, long, today);
  if (!a || !long) return null;
  const totalWeeks = Math.max(1, weeksBetween(today, long.endDate));
    // The straight line to the long goal, but never faster than a comfortable pace (0.5% of body weight a week), and when the real pace so far has been
  // well below the line, only about 1.3 times the real pace: a checkpoint that cannot be reached is no use.
  const pathPerWeek = Math.max(0, (a.now.fatKg - a.goal.fatKg) / totalWeeks);
  let perWeek = Math.min(pathPerWeek, a.now.weightKg * 0.005);
  let slowed = perWeek < pathPerWeek - 0.005;
  if (actualFatPerWeekKg !== null && actualFatPerWeekKg < perWeek * 0.8) {
    perWeek = Math.min(perWeek, Math.max(actualFatPerWeekKg * 1.3, 0.15));
    slowed = true;
  }
  const fat = Math.max(a.goal.fatKg, a.now.fatKg - perWeek * weeks);
  const lean = a.now.leanKg + Math.max(0, a.goal.leanKg - a.now.leanKg) * Math.min(1, weeks / totalWeeks);
  const start = pointOf(a.now.weightKg, a.now.fatKg);
  const checkpoint = pointOf(fat + lean, fat);
  const endDate = addDays(today, weeks * 7 - 1);
  const sessions = Math.max(2, Math.min(6, Math.round(sessionsPerWeek) || 4));

  const sorted = [...levels].sort((x, y) => x.score - y.score);
  const weak = levels.length >= 2 && sorted[0] && levels.some((g) => g.score - sorted[0]!.score >= 0.4) ? sorted[0] : null;
  const weakTarget = weak ? Math.min(5, round1(weak.score + 0.5)) : null;
  const fatPerWeek = round2(Math.max(0, (start.fatKg - checkpoint.fatKg) / weeks));

  const lines = [
    `体：体重${checkpoint.weightKg}kg・体脂肪率${checkpoint.bodyFatPercent}%（いまは${start.weightKg}kg・${start.bodyFatPercent}%。脂肪を週${fatPerWeek}kgずつ減らすペース${slowed ? "。長期目標の直線より緩やかな、届く範囲の目標です" : ""}）`,
    weak ? `強さ：${weak.group}の水準を、${weak.score}から${weakTarget}へ（5段階。最も強い部位との差を縮める）` : null,
    `習慣：週${sessions}回のトレーニング`,
  ].filter((l): l is string => l !== null);
  const goal: Goal = {
    title: `${weeks}週間：体重${checkpoint.weightKg}kg・体脂肪率${checkpoint.bodyFatPercent}%${weak ? `、${weak.group}を強化` : ""}`,
    details: lines.join("\n"),
    startDate: today,
    endDate,
    targetWeightKg: checkpoint.weightKg,
    targetBodyFatPercent: checkpoint.bodyFatPercent,
    sessionsPerWeek: sessions,
  };
  return { goal, state: { key: midKey({ startDate: today, endDate }), startDate: today, endDate, start, checkpoint, weakGroup: weak?.group ?? null, weakStartScore: weak ? weak.score : null, weakTargetScore: weakTarget, sessionsPerWeek: sessions } };
}

export type Status = "early" | "ok" | "watch" | "behind";

export interface MidProgress {
  status: Status;
  weeksElapsed: number;
  weeksTotal: number;
  /** One line per part, each starting with "◯", "△" or "×" (or "－" when it cannot be judged yet). */
  lines: string[];
}

const STATUS_RANK: Record<Status, number> = { early: 0, ok: 1, watch: 2, behind: 3 };

/** Where the middle goal stands today, from the numbers actually measured. */
export function midProgress(state: MidState, baseline: Baseline | null, levels: GroupLevel[], today: string, sessionsPerWeek: number): MidProgress {
  const total = Math.max(1, weeksBetween(state.startDate, state.endDate) + 1 / 7);
  const elapsed = Math.max(0, Math.min(total, weeksBetween(state.startDate, today)));
  const frac = elapsed / total;
  const judged = elapsed >= 2;
  const lines: string[] = [];
  let worst: Status = judged ? "ok" : "early";
  const bump = (s: Status): void => {
    if (STATUS_RANK[s] > STATUS_RANK[worst]) worst = s;
  };

  // body
  if (baseline && baseline.bodyFatPercent !== null && baseline.leanMassKg !== null) {
    const fatNow = baseline.weightKg - baseline.leanMassKg;
    const plannedFat = state.start.fatKg + (state.checkpoint.fatKg - state.start.fatKg) * frac;
    const late = fatNow - plannedFat; // positive = more fat than the path
    const lost = state.start.fatKg - fatNow;
    const text = `体：脂肪は${lost >= 0 ? `${round1(lost)}kg減` : `${round1(-lost)}kg増`}（いまの予定は${round1(state.start.fatKg - plannedFat)}kg減）。体重${baseline.weightKg}kg・体脂肪率${baseline.bodyFatPercent}%`;
    if (!judged) lines.push(`－ ${text}`);
    else if (late <= 0.4) lines.push(`◯ ${text}`);
    else if (late <= 1) {
      lines.push(`△ ${text}`);
      bump("watch");
    } else {
      lines.push(`× ${text}`);
      bump("behind");
    }
    if (judged && baseline.leanMassKg < state.start.leanKg - 0.8) {
      lines.push(`× 除脂肪量が${round1(state.start.leanKg - baseline.leanMassKg)}kg減っています（筋肉が落ちている可能性。食事の量・たんぱく質・睡眠を確認）`);
      bump("behind");
    }
  } else lines.push("－ 体：体の記録が足りません");

  // strength
  if (state.weakGroup && state.weakStartScore !== null && state.weakTargetScore !== null) {
    const now = levels.find((g) => g.group === state.weakGroup);
    const planned = state.weakStartScore + (state.weakTargetScore - state.weakStartScore) * frac;
    if (!now) lines.push(`－ 強さ：${state.weakGroup}の、基準のある種目の記録がありません`);
    else {
      const text = `強さ：${state.weakGroup}は${now.score}（出発点${state.weakStartScore}・目標${state.weakTargetScore}・いまの予定${round1(planned)}）`;
      if (elapsed < 3) lines.push(`－ ${text}`);
      else if (now.score >= planned - 0.1) lines.push(`◯ ${text}`);
      else if (now.score >= planned - 0.35) {
        lines.push(`△ ${text}`);
        bump("watch");
      } else {
        lines.push(`× ${text}`);
        bump("behind");
      }
    }
  }

  // habit
  const text = `習慣：直近4週間の平均は週${round1(sessionsPerWeek)}回（目標は週${state.sessionsPerWeek}回）`;
  if (!judged) lines.push(`－ ${text}`);
  else if (sessionsPerWeek >= state.sessionsPerWeek - 0.5) lines.push(`◯ ${text}`);
  else if (sessionsPerWeek >= state.sessionsPerWeek - 1.2) {
    lines.push(`△ ${text}`);
    bump("watch");
  } else {
    lines.push(`× ${text}`);
    bump("behind");
  }
  return { status: worst, weeksElapsed: round1(elapsed), weeksTotal: round1(total), lines };
}

export const STATUS_LABEL: Record<Status, string> = { early: "判定は2週間後から", ok: "順調", watch: "やや遅れ", behind: "遅れ" };

// ---------------------------------------------------------------- Long goal pace

export interface LongStart {
  key: string;
  date: string;
  fatKg: number;
  leanKg: number;
}

const longKey = (g: { startDate: string; endDate: string; targetWeightKg?: number | null; targetBodyFatPercent?: number | null }): string => `${g.startDate}|${g.endDate}|${g.targetWeightKg ?? ""}|${g.targetBodyFatPercent ?? ""}`;

/** The body at the time the long goal was first seen (stored once per goal). */
export async function longStartFor(kv: KvLike, long: Goal, baseline: Baseline | null, today: string): Promise<LongStart | null> {
  const key = longKey(long);
  try {
    const stored = JSON.parse((await kv.get("goal:long-start")) ?? "null") as LongStart | null;
    if (stored && stored.key === key) return stored;
  } catch {
    // fall through: a new start is stored below
  }
  if (!baseline || baseline.leanMassKg === null) return null;
  const start: LongStart = { key, date: today, fatKg: round1(baseline.weightKg - baseline.leanMassKg), leanKg: round1(baseline.leanMassKg) };
  await kv.put("goal:long-start", JSON.stringify(start));
  return start;
}

export interface LongPace {
  status: Status;
  lines: string[];
  /** Fat lost per week since the start (null before it can be judged). */
  actualFatPerWeekKg: number | null;
  /** When the goal would be reached at a pace a little above the actual one (null when it is reached or cannot be told). */
  proposedEnd: string | null;
}

/** Actual pace against the pace the long goal needs, and the date the goal would be reached at the actual pace. Judged from 3 weeks after the start. */
export function longPace(start: LongStart | null, baseline: Baseline | null, long: Goal | null | undefined, today: string): LongPace | null {
  if (!start || !baseline || baseline.leanMassKg === null || !long || typeof long.targetWeightKg !== "number" || typeof long.targetBodyFatPercent !== "number") return null;
  const goalFat = (long.targetWeightKg * long.targetBodyFatPercent) / 100;
  const fatNow = baseline.weightKg - baseline.leanMassKg;
  const weeks = weeksBetween(start.date, today);
  const none = { actualFatPerWeekKg: null, proposedEnd: null };
  if (weeks < 3) return { status: "early", lines: [`ペースの判定は、${md(addDays(start.date, 21))}以降に出ます（${md(start.date)}の体を出発点に、実際の減り方を見ます）。`], ...none };
  const lost = start.fatKg - fatNow;
  const actual = lost / weeks;
  const reached = fatNow <= goalFat + 0.2;
  const rawLeft = weeksBetween(today, long.endDate);
  // the date at a pace a little above the actual one (never slower than 0.12 kg a week, so the date stays within reach of a plan)
  const pace = Math.max(actual * 1.2, 0.12);
  const proposedEnd = reached ? null : addDays(today, Math.min(450, Math.ceil(((fatNow - goalFat) / pace) * 7)));
  const ymd = (d: string): string => `${d.slice(0, 4)}年${md(d)}`;
  const head = `実際のペース：脂肪は${md(start.date)}から${round1(lost)}kg減（週${round2(actual)}kg）。`;
  if (reached) return { status: "ok", lines: [`${head}脂肪量は、目標に届いています。`], actualFatPerWeekKg: round2(actual), proposedEnd: null };
  if (rawLeft <= 0) {
    return { status: "behind", lines: [`${head}期限（${ymd(long.endDate)}）を過ぎましたが、脂肪があと${round1(fatNow - goalFat)}kg残っています。同じ目標のまま、期限を${ymd(proposedEnd!)}ごろに延ばすか、目標を見直します。`], actualFatPerWeekKg: round2(actual), proposedEnd };
  }
  if (rawLeft < 2) {
    return { status: "behind", lines: [`${head}期限（${ymd(long.endDate)}）まであと${Math.round(rawLeft * 7)}日で、脂肪があと${round1(fatNow - goalFat)}kg残っています。この日数では届きません。期限を${ymd(proposedEnd!)}ごろに延ばすか、目標を見直します。`], actualFatPerWeekKg: round2(actual), proposedEnd };
  }
  const needed = (fatNow - goalFat) / rawLeft;
  const ratio = needed > 0 ? actual / needed : 1;
  const status: Status = ratio >= 0.85 ? "ok" : ratio >= 0.55 ? "watch" : "behind";
  const lines = [`${head}期限までに必要なのは、週${round2(needed)}kgです。`];
  if (status === "ok") lines.push("目標に向けて、順調なペースです。");
  else if (actual > 0.02) {
    const reach = addDays(today, Math.ceil(((fatNow - goalFat) / actual) * 7));
    lines.push(`このままのペースだと、目標に届くのは${ymd(reach)}ごろです（期限は${ymd(long.endDate)}）。期限を${ymd(proposedEnd!)}ごろに延ばす、体脂肪率の目標を緩める、週0.3〜0.5kgのペースを取り戻す（食事を1日200〜300kcal減らす、など）かを考えます。`);
  } else lines.push("脂肪が、ほとんど減っていません。このままだと、期限までに届きません。期限や目標の見直しを、おすすめします。");
  return { status, lines, actualFatPerWeekKg: round2(actual), proposedEnd };
}
// ---- END OF midgoal.ts ----