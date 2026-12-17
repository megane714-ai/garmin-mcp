/**
 * Which Garmin plans (workout menus) show an old weight.
 *
 * A Garmin plan keeps the weight that was typed into it. When the person raises the weight during a workout, the record is right but the plan
 * still shows the old weight next time. The plan cannot be changed from here (Garmin Connect is read-only), so this finds the exercises where
 * the plan is probably out of date and says which weight to type into the plan.
 */

import type { ExerciseAdvice, StoredWorkout } from "./weekly-report";

export interface PlanUpdate {
  /** The plan (the workout's name on the watch). */
  plan: string;
  exercise: string;
  /** The weight the plan probably shows now (where the last workout started). */
  planKg: number;
  /** The weight to put into the plan. */
  newKg: number;
  reason: string;
}

const kgText = (kg: number): string => `${Math.round(kg * 100) / 100}kg`;

function weightsOf(sets: { reps: number | null; weightKg: number | null }[]): number[] {
  return sets.filter((s) => typeof s.reps === "number" && s.reps > 0 && typeof s.weightKg === "number" && s.weightKg > 0).map((s) => s.weightKg as number);
}

/** Plans in the order of their latest workout, with each plan's workouts newest first. */
export function groupByPlan(workouts: StoredWorkout[]): { plan: string; sessions: StoredWorkout[] }[] {
  const byPlan = new Map<string, StoredWorkout[]>();
  for (const w of workouts) {
    if (w.source === "manual") continue; // typed in by hand: there is no plan on the watch
    const list = byPlan.get(w.name) ?? [];
    list.push(w);
    byPlan.set(w.name, list);
  }
  return [...byPlan.entries()]
    .map(([plan, sessions]) => ({ plan, sessions: sessions.sort((a, b) => b.date.localeCompare(a.date) || b.activityId.localeCompare(a.activityId)) }))
    .sort((a, b) => b.sessions[0]!.date.localeCompare(a.sessions[0]!.date));
}

/**
 * For every exercise in each plan's latest workout:
 *  - the weight was raised during that workout: the plan still shows the first weight;
 *  - or the last workout ended heavier than this one started: the plan was not updated after it.
 * (A weight going down inside a workout is never suggested: it is normally a planned step down.)
 */
export function planUpdates(workouts: StoredWorkout[]): PlanUpdate[] {
  const out: PlanUpdate[] = [];
  for (const { plan, sessions } of groupByPlan(workouts)) {
    const latest = sessions[0]!;
    const before = sessions[1];
    for (const e of latest.exercises) {
      const w = weightsOf(e.sets);
      if (w.length < 2) continue;
      const first = w[0]!;
      const heaviest = Math.max(...w);
      let newKg = first;
      let reason = "";
      if (heaviest > first) {
        newKg = heaviest;
        reason = `${latest.date.slice(5).replace("-", "/")}の途中で、${kgText(first)}から${kgText(heaviest)}に上げました`;
      }
      // A lower weight later in the workout is not suggested for the plan: it is usually a planned step down
      // (another grip or muscle focus on the same machine, a drop set), not a plan that became too heavy.
      const prev = before?.exercises.find((x) => x.exercise === e.exercise);
      const pw = prev ? weightsOf(prev.sets) : [];
      if (pw.length) {
        const prevEnd = pw[pw.length - 1]!;
        if (prevEnd > first && prevEnd > newKg) {
          newKg = prevEnd;
          reason = `前回（${before!.date.slice(5).replace("-", "/")}）は${kgText(prevEnd)}まで上げましたが、今回は${kgText(first)}から始まっています`;
        }
      }
      if (newKg !== first) {
        out.push({ plan, exercise: e.exercise, planKg: first, newKg, reason });
        continue;
      }
      // Started heavier than last time: the plan on the watch is not readable, so it cannot be known whether it was changed beforehand
      // or only for that day. Ask once ("done" in the app clears it for this weight).
      const prevFirst = pw[0];
      if (prevFirst !== undefined && first > prevFirst) {
        out.push({ plan, exercise: e.exercise, planKg: prevFirst, newKg: first, reason: `前回は${kgText(prevFirst)}から、${latest.date.slice(5).replace("-", "/")}は${kgText(first)}から始めました。ウォッチのワークアウトも${kgText(first)}になっているか、確認してください` });
      }
    }
  }
  return out;
}

/** An update whose weight is already beaten by a recommended weight-up: the plan should get the advised weight instead. */
export function withAdvice(updates: PlanUpdate[], advice: ExerciseAdvice[]): PlanUpdate[] {
  return updates.map((u) => {
    const a = advice.find((x) => x.exercise === u.exercise);
    if (a && a.action === "increase" && a.nextWeightKg !== null && a.nextWeightKg > u.newKg) {
      return { ...u, newKg: a.nextWeightKg, reason: `${u.reason}。さらに、重量アップの条件を満たしているので、${kgText(a.nextWeightKg)}を提案します` };
    }
    return u;
  });
}

// ---------------------------------------------------------------- Dismissing notices

interface KvLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
}

/** What the person has dealt with: updates done on the watch (until the suggested weight changes), exercises and plans not to be told about. */
export interface PlanAcks {
  done: Record<string, string>;
  muted: string[];
  mutedPlans: string[];
}
const ACK_KEY = "planupd:ack";

export async function loadPlanAcks(kv: KvLike): Promise<PlanAcks> {
  try {
    const p = JSON.parse((await kv.get(ACK_KEY)) ?? "{}") as Partial<PlanAcks>;
    return { done: p.done && typeof p.done === "object" ? p.done : {}, muted: Array.isArray(p.muted) ? p.muted : [], mutedPlans: Array.isArray(p.mutedPlans) ? p.mutedPlans : [] };
  } catch {
    return { done: {}, muted: [], mutedPlans: [] };
  }
}

const HIDDEN_KEY = "plan:hidden";

/** Workouts the person hid (an old workout that is no longer on the watch): left out of the lists, the suggestions and the notices. */
export async function loadHiddenWorkouts(kv: KvLike): Promise<string[]> {
  try {
    const parsed = JSON.parse((await kv.get(HIDDEN_KEY)) ?? "[]") as unknown;
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export async function setWorkoutHidden(kv: KvLike, name: string, hidden: boolean): Promise<string[]> {
  const list = (await loadHiddenWorkouts(kv)).filter((x) => x !== name);
  if (hidden && name) list.push(name);
  await kv.put(HIDDEN_KEY, JSON.stringify(list.slice(-40)));
  return list;
}

export type AckMode = "done" | "mute" | "mute-plan" | "unmute" | "unmute-plan";

/** Records the person's choice about a notice. For "done", value is the update's value (the notice comes back only if the suggested weight changes). */
export async function ackPlanUpdate(kv: KvLike, mode: AckMode, plan: string, exercise = "", value = ""): Promise<void> {
  const acks = await loadPlanAcks(kv);
  const key = `${plan}|${exercise}`;
  if (mode === "done") acks.done[key] = value;
  else if (mode === "mute") acks.muted = [...new Set([...acks.muted, key])];
  else if (mode === "mute-plan") acks.mutedPlans = [...new Set([...acks.mutedPlans, plan])];
  else if (mode === "unmute") acks.muted = acks.muted.filter((k) => k !== key);
  else if (mode === "unmute-plan") acks.mutedPlans = acks.mutedPlans.filter((p) => p !== plan);
  const keys = Object.keys(acks.done);
  if (keys.length > 300) for (const k of keys.slice(0, keys.length - 300)) delete acks.done[k];
  await kv.put(ACK_KEY, JSON.stringify(acks), { expirationTtl: 400 * 86400 });
}

export function visibleUpdates(updates: PlanUpdate[], acks: PlanAcks): PlanUpdate[] {
  return updates.filter((u) => !(acks.mutedPlans.includes(u.plan) || acks.muted.includes(planUpdateKey(u)) || acks.done[planUpdateKey(u)] === planUpdateValue(u)));
}

export const planUpdateKey = (u: PlanUpdate): string => `${u.plan}|${u.exercise}`;
export const planUpdateValue = (u: PlanUpdate): string => `${u.planKg}>${u.newKg}`;

export function describePlanUpdate(u: PlanUpdate): string {
  return `・${u.plan}／${u.exercise}：ワークアウト ${kgText(u.planKg)} → ${kgText(u.newKg)}（${u.reason}）`;
}
// ---- END OF plan-updates.ts ----