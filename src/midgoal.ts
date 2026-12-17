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
export function deriveMid(baseline: Baseline | null, long: Goal | null | undefined, levels: GroupLevel[], today: string, sessionsPerWeek: number, weeks = 12): DerivedMid | null {
  const a: Assessment | null = assessBodyGoal(baseline, long, today);
  if (!a || !long) return null;
  const totalWeeks = Math.max(1, weeksBetween(today, long.endDate));
  const frac = Math.min(1, weeks / totalWeeks);
  const fat = a.now.fatKg + (a.goal.fatKg - a.now.fatKg) * frac;
  const lean = a.now.leanKg + Math.max(0, a.goal.leanKg - a.now.leanKg) * frac;
  const start = pointOf(a.now.weightKg, a.now.fatKg);
  const checkpoint = pointOf(fat + lean, fat);
  const endDate = addDays(today, weeks * 7 - 1);
  const sessions = Math.max(2, Math.min(6, Math.round(sessionsPerWeek) || 4));

  const sorted = [...levels].sort((x, y) => x.score - y.score);
  const weak = levels.length >= 2 && sorted[0] && levels.some((g) => g.score - sorted[0]!.score >= 0.4) ? sorted[0] : null;
  const weakTarget = weak ? Math.min(5, round1(weak.score + 0.5)) : null;
  const fatPerWeek = round2(Math.max(0, (start.fatKg - checkpoint.fatKg) / weeks));

  const lines = [
    `体：体重${checkpoint.weightKg}kg・体脂肪率${checkpoint.bodyFatPercent}%（いまは${start.weightKg}kg・${start.bodyFatPercent}%。脂肪を週${fatPerWeek}kgずつ減らすペース）`,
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
}

/** Actual pace against the pace the long goal needs, and the date the goal would be reached at the actual pace. Judged from 3 weeks after the start. */
export function longPace(start: LongStart | null, baseline: Baseline | null, long: Goal | null | undefined, today: string): LongPace | null {
  if (!start || !baseline || baseline.leanMassKg === null || !long || typeof long.targetWeightKg !== "number" || typeof long.targetBodyFatPercent !== "number") return null;
  const goalFat = (long.targetWeightKg * long.targetBodyFatPercent) / 100;
  const fatNow = baseline.weightKg - baseline.leanMassKg;
  const weeks = weeksBetween(start.date, today);
  if (weeks < 3) return { status: "early", lines: [`ペースの判定は、${md(addDays(start.date, 21))}以降に出ます（${md(start.date)}の体を出発点に、実際の減り方を見ます）。`] };
  const lost = start.fatKg - fatNow;
  const actual = lost / weeks;
  const weeksLeft = Math.max(0.1, weeksBetween(today, long.endDate));
  const needed = (fatNow - goalFat) / weeksLeft;
  const plannedFromStart = (start.fatKg - goalFat) / Math.max(1, weeksBetween(start.date, long.endDate));
  if (fatNow <= goalFat + 0.2) return { status: "ok", lines: ["脂肪量は、目標に届いています。"] };
  const lines = [`実際のペース：脂肪は${md(start.date)}から${round1(lost)}kg減（週${round2(actual)}kg）。目標の期限までに必要なのは、週${round2(needed)}kgです。`];
  let status: Status;
  if (actual >= plannedFromStart * 0.8) status = "ok";
  else if (actual >= plannedFromStart * 0.5) status = "watch";
  else status = "behind";
  if (status === "ok") lines.push("目標に向けて、順調なペースです。");
  else if (actual > 0.02) {
    const reach = addDays(today, Math.ceil(((fatNow - goalFat) / actual) * 7));
    lines.push(`このペースが続くと、目標に届くのは${reach.slice(0, 4)}年${md(reach)}ごろです（期限は${long.endDate.slice(0, 4)}年${md(long.endDate)}）。期限を延ばすか、体脂肪率の目標を緩めるか、週0.3〜0.5kgのペースを取り戻す（食事を1日200〜300kcal減らす、など）かを考えます。`);
  } else lines.push("脂肪が、ほとんど減っていません。このままだと、期限までに届きません。期限や目標の見直しを、おすすめします。");
  return { status, lines };
}
// ---- END OF midgoal.ts ----