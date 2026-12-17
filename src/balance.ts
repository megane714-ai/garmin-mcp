/**
 * Balance between muscle groups: which group is falling behind. Worked out in code from two things that can be compared across groups:
 *  - volume: sets per week over the last 4 weeks against the weekly target of the group;
 *  - progress: the change of the estimated 1RM of the group's exercises, last 4 weeks against the 4 weeks before (same exercise, so machines and
 *    dumbbells are never compared with each other).
 * The weights of different exercises are NOT compared (a dumbbell is per hand, a machine has its own lever), which would call a group weak by mistake.
 * Groups the person chose to strengthen are held to a stricter volume line; every group is checked either way, so a neglected group shows up even when
 * it was not chosen.
 */

import { bestE1rm } from "./insights";
import { defaultTargetOf, EXPECTED_GROUPS, type GroupTargets, type KvLike, type StoredWorkout } from "./weekly-report";

const FOCUS_KEY = "balance:focus";
export const MAX_FOCUS = 3;

export async function loadFocus(kv: KvLike): Promise<string[]> {
  try {
    const parsed = JSON.parse((await kv.get(FOCUS_KEY)) ?? "[]") as unknown;
    return Array.isArray(parsed) ? normalizeFocus(parsed) : [];
  } catch {
    return [];
  }
}

export function normalizeFocus(list: unknown[]): string[] {
  const seen: string[] = [];
  for (const g of list) if (typeof g === "string" && (EXPECTED_GROUPS as readonly string[]).includes(g) && !seen.includes(g)) seen.push(g);
  return seen.slice(0, MAX_FOCUS);
}

export async function saveFocus(kv: KvLike, list: unknown[]): Promise<string[]> {
  const clean = normalizeFocus(list);
  await kv.put(FOCUS_KEY, JSON.stringify(clean));
  return clean;
}

export interface BalanceRow {
  group: string;
  focus: boolean;
  /** Average sets per week, last 4 weeks. */
  weeklySets: number;
  targetSets: number;
  volumePercent: number;
  /** Change of the estimated 1RM in percent, or null when no exercise has both periods. */
  trendPercent: number | null;
  trendExercises: number;
  daysSince: number | null;
  lagging: boolean;
  reasons: string[];
}

const day = (d: string): number => Math.floor(new Date(`${d}T00:00:00Z`).getTime() / 86400000);
const groupOf = (name: string): string | null => EXPECTED_GROUPS.find((g) => name.includes(g) || (g === "脚" && name.includes("足"))) ?? null;
const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2]! : (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2;
};

export function evaluateBalance(split: StoredWorkout[], targets: GroupTargets, focus: string[], today: string): BalanceRow[] {
  const now = day(today);
  const rows: BalanceRow[] = EXPECTED_GROUPS.map((group) => {
    let sets = 0;
    let last: string | null = null;
    const recent = new Map<string, number>();
    const earlier = new Map<string, number>();
    for (const w of split) {
      if (groupOf(w.name) !== group) continue;
      const age = now - day(w.date);
      if (age < 0 || age > 55) continue;
      if (age <= 27) {
        sets += w.exercises.reduce((n, e) => n + e.sets.length, 0);
        if (last === null || w.date > last) last = w.date;
      }
      for (const e of w.exercises) {
        const v = bestE1rm(e.sets);
        if (v === null) continue;
        const bucket = age <= 27 ? recent : earlier;
        bucket.set(e.exercise, Math.max(bucket.get(e.exercise) ?? 0, v));
      }
    }
    const changes: number[] = [];
    for (const [ex, r] of recent) {
      const e = earlier.get(ex);
      if (e) changes.push((r / e - 1) * 100);
    }
    const target = Number.isInteger(targets[group]) && targets[group]! > 0 ? targets[group]! : defaultTargetOf(group);
    const weekly = Math.round((sets / 4) * 10) / 10;
    return {
      group,
      focus: focus.includes(group),
      weeklySets: weekly,
      targetSets: target,
      volumePercent: Math.round((weekly / target) * 100),
      trendPercent: changes.length ? Math.round(median(changes) * 10) / 10 : null,
      trendExercises: changes.length,
      daysSince: last ? now - day(last) : null,
      lagging: false,
      reasons: [],
    };
  });
  const trends = rows.filter((r) => r.trendPercent !== null).map((r) => r.trendPercent as number);
  const mid = trends.length >= 3 ? median(trends) : null;
  for (const r of rows) {
    const line = r.focus ? 90 : 70;
    if (r.volumePercent < line && r.daysSince !== null) r.reasons.push(`週${r.weeklySets}セット（目標${r.targetSets}の${r.volumePercent}%）`);
    if (r.trendPercent !== null && r.trendPercent < 0) r.reasons.push(`推定1RMが、前の4週間より${Math.abs(r.trendPercent)}%低下`);
    else if (r.trendPercent !== null && mid !== null && r.trendPercent < mid - 4 && r.trendPercent < 3) r.reasons.push(`伸びが+${r.trendPercent}%で、他部位（中央値+${Math.round(mid * 10) / 10}%）より小さい`);
    if (r.daysSince === null || r.daysSince >= 14) r.reasons.push(r.daysSince === null ? "直近4週間は記録なし" : `最後のトレーニングから${r.daysSince}日`);
    r.lagging = r.reasons.length > 0;
  }
  return rows.sort((a, b) => Number(b.lagging) - Number(a.lagging) || Number(b.focus) - Number(a.focus) || a.volumePercent - b.volumePercent);
}
// ---- END OF balance.ts ----