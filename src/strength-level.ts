/**
 * Strength level per muscle group, from the exercises that have a published standard, so a group that lags behind the strongest one shows up.
 *
 * Source: Strength Level's standards (strengthlevel.com, male, one-rep max). Its tables give the weight for beginner / novice / intermediate / advanced /
 * elite. The bodyweight ratios of dumbbell bench press (0.20 / 0.35 / 0.50 / 0.70 / 0.90 x bodyweight) are published directly; the other exercises
 * were converted through the published side-by-side tables (each against the dumbbell bench press at the same level), so they carry an error of a few
 * percent. The levels are rough: 5 steps, community data, and they assume the machine or cable gives the same load as in the data.
 * Only exercises with a standard are judged (no standard: not judged), and the weights of different exercises are never compared directly.
 */

import type { ExerciseSettings, StoredWorkout } from "./weekly-report";

export const LEVEL_NAMES = ["初心者", "初級", "中級", "上級", "エリート"];

export interface Standard {
  key: string;
  group: string;
  label: string;
  /** Bodyweight ratios of the 1RM at beginner, novice, intermediate, advanced, elite. */
  ratios: [number, number, number, number, number];
  /** True when the weight is per dumbbell. */
  perDumbbell: boolean;
  match: RegExp;
  /** Multiplier for a variation (the incline press is lighter than the flat one). */
  factor?: number;
  /** True for bodyweight exercises: `ratios` are reps (best set, no added weight), not a bodyweight ratio. */
  reps?: boolean;
}

export const STANDARDS: Standard[] = [
  { key: "dbbench", group: "胸", label: "ダンベルベンチプレス", ratios: [0.2, 0.35, 0.5, 0.7, 0.9], perDumbbell: true, match: /^ダンベル・ベンチプレス$/ },
  { key: "dbbench-incline", group: "胸", label: "インクライン・ダンベルプレス", ratios: [0.2, 0.35, 0.5, 0.7, 0.9], perDumbbell: true, match: /インクライン.*ダンベル.*(ベンチ|プレス)|ダンベル.*インクライン.*(ベンチ|プレス)/, factor: 0.85 },
  { key: "dbfly", group: "胸", label: "ダンベルフライ", ratios: [0.08, 0.19, 0.3, 0.45, 0.63], perDumbbell: true, match: /ダンベル.?フライ/ },
  { key: "pullup", group: "背中", label: "懸垂", ratios: [1, 6, 13, 24, 34], perDumbbell: false, reps: true, match: /^(?!.*アシス[トテ]).*(懸垂|プルアップ|チンニング|チンアップ)/ },
  { key: "dips", group: "胸", label: "ディップス", ratios: [3, 10, 20, 31, 43], perDumbbell: false, reps: true, match: /^(?!.*ベンチ).*ディップ/ },
  { key: "lpd", group: "背中", label: "ラットプルダウン", ratios: [0.49, 0.75, 1.0, 1.32, 1.64], perDumbbell: false, match: /ラットプルダウン/ },
  { key: "row", group: "背中", label: "シーテッドロー", ratios: [0.48, 0.81, 1.11, 1.48, 1.85], perDumbbell: false, match: /シーテッド.*ロー(?!イング)|ケーブルロー/ },
  { key: "dbrow", group: "背中", label: "ダンベルロー", ratios: [0.2, 0.36, 0.55, 0.78, 1.02], perDumbbell: true, match: /ダンベル.*ロー(?!イング)/ },
  { key: "dbpress", group: "肩", label: "ダンベルショルダープレス", ratios: [0.156, 0.275, 0.4, 0.56, 0.716], perDumbbell: true, match: /ダンベル.*ショルダープレス|ショルダープレス.*ダンベル/ },
  { key: "lateral", group: "肩", label: "ダンベルサイドレイズ", ratios: [0.047, 0.121, 0.211, 0.318, 0.444], perDumbbell: true, match: /^ダンベル・サイドレイズ$/ },
  { key: "dbcurl", group: "二頭筋", label: "ダンベルカール", ratios: [0.078, 0.177, 0.3, 0.46, 0.63], perDumbbell: true, match: /ダンベル.*カール/ },
  { key: "legpress", group: "脚", label: "レッグプレス", ratios: [1.1, 1.92, 2.78, 3.87, 5.0], perDumbbell: false, match: /レッグプレス/ },
];

export const standardFor = (exercise: string): Standard | null => STANDARDS.find((s) => s.match.test(exercise)) ?? null;

/** Level as a number: 0 to 5 (1 = beginner, 3 = intermediate, 5 = elite), interpolated between the published steps. */
export function levelScore(ratio: number, ratios: Standard["ratios"]): number {
  if (ratio <= 0) return 0;
  if (ratio < ratios[0]) return Math.round((ratio / ratios[0]) * 100) / 100;
  for (let i = 0; i < 4; i++) {
    if (ratio <= ratios[i + 1]!) return Math.round((i + 1 + (ratio - ratios[i]!) / (ratios[i + 1]! - ratios[i]!)) * 100) / 100;
  }
  return 5;
}

/** The ratio that belongs to a level score (the other way round). */
export function ratioAt(score: number, ratios: Standard["ratios"]): number {
  if (score <= 1) return ratios[0] * Math.max(0, score);
  if (score >= 5) return ratios[4];
  const i = Math.min(3, Math.floor(score) - 1);
  return ratios[i]! + (score - 1 - i) * (ratios[i + 1]! - ratios[i]!);
}

export const levelName = (score: number): string => (score < 1 ? "初心者未満" : LEVEL_NAMES[Math.min(4, Math.round(score) - 1)]!);

/** Best estimated 1RM from sets of 12 reps or fewer (long sets overstate it). */
/** Most reps in one set without added weight (1 to 60). */
function bestBodyweightReps(sets: { reps: number | null; weightKg: number | null }[]): number | null {
  let best: number | null = null;
  for (const s of sets) {
    if (typeof s.reps !== "number" || s.reps < 1 || s.reps > 60 || (typeof s.weightKg === "number" && s.weightKg > 0)) continue;
    if (best === null || s.reps > best) best = s.reps;
  }
  return best;
}

function e1rmShort(sets: { reps: number | null; weightKg: number | null }[]): number | null {
  let best: number | null = null;
  for (const s of sets) {
    if (typeof s.reps !== "number" || s.reps <= 0 || s.reps > 12 || typeof s.weightKg !== "number" || s.weightKg <= 0) continue;
    const v = s.weightKg * (1 + s.reps / 30);
    if (best === null || v > best) best = v;
  }
  return best === null ? null : Math.round(best * 10) / 10;
}

export interface ExerciseLevel {
  exercise: string;
  label: string;
  e1rmKg: number;
  ratio: number;
  score: number;
  sessions: number;
  /** "reps" = bodyweight exercise: e1rmKg holds the best number of reps, ratio the same, and the targets are reps. */
  unit: "kg" | "reps";
  /** The 1RM that would match the strongest group's level, and the weight for 10 reps at that 1RM. */
  targetE1rmKg: number | null;
  targetTenRepKg: number | null;
}

export interface GroupLevel {
  group: string;
  score: number;
  exercises: ExerciseLevel[];
  /** Levels below the strongest group; null for the strongest. */
  gap: number | null;
  behind: boolean;
}

const day = (d: string): number => Math.floor(new Date(`${d}T00:00:00Z`).getTime() / 86400000);

/** Levels per group over the last 56 days, for the exercises that have a standard. Groups without any such exercise are left out. */
export function strengthLevels(split: StoredWorkout[], bodyKg: number | null, today: string, settings: ExerciseSettings = {}): GroupLevel[] {
  if (!bodyKg || bodyKg <= 0) return [];
  const best = new Map<string, { e1: number; sessions: Set<string>; std: Standard }>();
  for (const w of split) {
    const age = day(today) - day(w.date);
    if (age < 0 || age > 55) continue;
    for (const e of w.exercises) {
      const std = standardFor(e.exercise);
      if (!std || w.date < (settings[e.exercise]?.formSince ?? "")) continue; // reps from before a change of form say nothing about the level now
      const v = std.reps ? bestBodyweightReps(e.sets) : e1rmShort(e.sets);
      if (v === null) continue;
      const cur = best.get(e.exercise) ?? { e1: 0, sessions: new Set<string>(), std };
      cur.e1 = Math.max(cur.e1, v);
      cur.sessions.add(w.date);
      best.set(e.exercise, cur);
    }
  }
  const byGroup = new Map<string, ExerciseLevel[]>();
  for (const [exercise, b] of best) {
    const ratio = b.std.reps ? b.e1 : b.e1 / (b.std.factor ?? 1) / bodyKg;
    const score = levelScore(ratio, b.std.ratios);
    const list = byGroup.get(b.std.group) ?? [];
    list.push({ exercise, label: b.std.label, e1rmKg: b.e1, ratio: Math.round(ratio * 100) / 100, score, sessions: b.sessions.size, unit: b.std.reps ? "reps" : "kg", targetE1rmKg: null, targetTenRepKg: null });
    byGroup.set(b.std.group, list);
  }
  const groups: GroupLevel[] = [...byGroup.entries()].map(([group, exercises]) => ({ group, score: Math.round((exercises.reduce((n, e) => n + e.score, 0) / exercises.length) * 100) / 100, exercises: exercises.sort((a, b) => b.sessions - a.sessions), gap: null, behind: false }));
  if (!groups.length) return [];
  const top = Math.max(...groups.map((g) => g.score));
  for (const g of groups) {
    g.gap = g.score >= top ? null : Math.round((top - g.score) * 100) / 100;
    g.behind = g.gap !== null && g.gap >= 0.8;
    for (const e of g.exercises) {
      const std = standardFor(e.exercise)!;
      if (g.gap !== null && e.score < top) {
        if (std.reps) {
          e.targetE1rmKg = Math.ceil(ratioAt(top, std.ratios));
          e.targetTenRepKg = null;
          continue;
        }
        const target = ratioAt(top, std.ratios) * (std.factor ?? 1) * bodyKg;
        e.targetE1rmKg = Math.round(target * 10) / 10;
        e.targetTenRepKg = Math.round((target / (1 + 10 / 30)) * 10) / 10;
      }
    }
  }
  return groups.sort((a, b) => b.score - a.score);
}

// ---------------------------------------------------------------- Push / pull balance of the training done

const PUSH = ["胸", "肩", "三頭筋"];
const PULL = ["背中", "二頭筋"];
const groupOf = (name: string): string | null => ["胸", "背中", "肩", "脚", "二頭筋", "三頭筋", "腹"].find((g) => name.includes(g) || (g === "脚" && name.includes("足"))) ?? null;

export interface PushPull {
  pushSets: number;
  pullSets: number;
  /** Pull / push. */
  ratio: number | null;
  /** Sets per week by group over the last 4 weeks. */
  weekly: { group: string; sets: number }[];
  lowerShare: number | null;
  notes: string[];
}

/**
 * What the training actually done in the last 4 weeks adds up to: pull sets against push sets (about 1 : 1 or more pulling is the usual aim, for the
 * shoulders and posture), and how much of it is legs. These are weekly averages.
 */
export function pushPullBalance(split: StoredWorkout[], today: string): PushPull {
  const sets = new Map<string, number>();
  for (const w of split) {
    const age = day(today) - day(w.date);
    if (age < 0 || age > 27) continue;
    const g = groupOf(w.name);
    if (!g) continue;
    sets.set(g, (sets.get(g) ?? 0) + w.exercises.reduce((n, e) => n + e.sets.filter((s) => typeof s.reps === "number" && s.reps > 0).length, 0));
  }
  const avg = (g: string): number => Math.round(((sets.get(g) ?? 0) / 4) * 10) / 10;
  const push = PUSH.reduce((n, g) => n + avg(g), 0);
  const pull = PULL.reduce((n, g) => n + avg(g), 0);
  const total = ["胸", "背中", "肩", "脚", "二頭筋", "三頭筋", "腹"].reduce((n, g) => n + avg(g), 0);
  const ratio = push > 0 ? Math.round((pull / push) * 100) / 100 : null;
  const notes: string[] = [];
  if (ratio !== null && ratio < 0.8) notes.push(`引く動き（背中・二頭筋）が、押す動き（胸・肩・三頭筋）の${Math.round(ratio * 100)}%です。押すのに偏っています。背中を、週に${Math.ceil(push - pull)}セットほど増やすと、釣り合います。`);
  else if (ratio !== null && ratio >= 0.8) notes.push("引く動きと押す動きは、釣り合っています。");
  const lowerShare = total > 0 ? Math.round((avg("脚") / total) * 100) : null;
  if (lowerShare !== null && lowerShare < 10) notes.push(`脚のセットが全体の${lowerShare}%です。全身のバランスでは、脚が少なめです。`);
  return { pushSets: push, pullSets: pull, ratio, weekly: ["胸", "背中", "肩", "脚", "二頭筋", "三頭筋", "腹"].map((g) => ({ group: g, sets: avg(g) })), lowerShare, notes };
}
// ---- END OF strength-level.ts ----