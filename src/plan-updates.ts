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
      const last = w[w.length - 1]!;
      const heaviest = Math.max(...w);
      let newKg = first;
      let reason = "";
      if (heaviest > first) {
        newKg = heaviest;
        reason = `${latest.date.slice(5).replace("-", "/")}の途中で、${kgText(first)}から${kgText(heaviest)}に上げました`;
      } else if (last < first) {
        newKg = last;
        reason = `${latest.date.slice(5).replace("-", "/")}の途中で、${kgText(first)}から${kgText(last)}に下げました`;
      }
      const prev = before?.exercises.find((x) => x.exercise === e.exercise);
      const pw = prev ? weightsOf(prev.sets) : [];
      if (pw.length) {
        const prevEnd = pw[pw.length - 1]!;
        if (prevEnd > first && prevEnd > newKg) {
          newKg = prevEnd;
          reason = `前回（${before!.date.slice(5).replace("-", "/")}）は${kgText(prevEnd)}まで上げましたが、今回は${kgText(first)}から始まっています`;
        }
      }
      if (newKg !== first) out.push({ plan, exercise: e.exercise, planKg: first, newKg, reason });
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

export const planUpdateKey = (u: PlanUpdate): string => `${u.plan}|${u.exercise}`;
export const planUpdateValue = (u: PlanUpdate): string => `${u.planKg}>${u.newKg}`;

export function describePlanUpdate(u: PlanUpdate): string {
  return `・${u.plan}／${u.exercise}：プラン ${kgText(u.planKg)} → ${kgText(u.newKg)}（${u.reason}）`;
}
// ---- END OF plan-updates.ts ----