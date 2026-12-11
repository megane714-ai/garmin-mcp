/**
 * Suggestions made in code, so the person does not have to enter things every week:
 *  - weekly target sets per muscle group (raised or lowered from the last 4 weeks),
 *  - long / mid / short goals (a short goal is set automatically; mid and long wait for one tap on /report/suggest).
 * The rules are fixed; the AI does not decide any number.
 */
import { ABS_VISIBLE_PERCENT, bodyCompReminder, distanceToBodyFat, loadBodyComps, type BodyComp } from "./bodycomp";
import {
  EXPECTED_GROUPS,
  defaultTargetOf,
  groupProgress,
  loadGoals,
  loadGroupTargets,
  nextMondayAfter,
  saveGoals,
  saveGroupTargets,
  shiftDate,
  type BodyNow,
  type Goal,
  type GoalLevel,
  type Goals,
  type GroupTargets,
  type KvLike,
  type StoredWorkout,
} from "./weekly-report";

export interface TargetSuggestion {
  group: string;
  from: number;
  to: number;
  reason: string;
}
export interface GoalSuggestion {
  level: GoalLevel;
  goal: Goal;
  reason: string;
}
/** Exercises whose muscle group could not be worked out (under "その他"), in the last weeks. */
export function unclassifiedExercises(all: StoredWorkout[], today: string): string[] {
  const from = shiftDate(today, -56);
  const names = new Set<string>();
  for (const w of all) {
    if (w.name !== "その他" || w.date < from) continue;
    for (const e of w.exercises) if (e.sets.some((x) => typeof x.reps === "number" && x.reps > 0)) names.add(e.exercise);
  }
  return [...names].sort((a, b) => a.localeCompare(b, "ja"));
}

const WEEKDAY_JA = ["日", "月", "火", "水", "木", "金", "土"];

/**
 * For each unclassified exercise: when it was last done, its sets, and what else was logged that day,
 * so the person can tell which machine it was (the watch sometimes records sets without an exercise name: "unknown exercise").
 */
export function unclassifiedDetails(all: StoredWorkout[], today: string): Record<string, string> {
  const from = shiftDate(today, -56);
  const out: Record<string, string> = {};
  for (const name of unclassifiedExercises(all, today)) {
    let found: { date: string; sets: { reps?: number | null; weightKg?: number | null }[] } | null = null;
    for (const w of all) {
      if (w.name !== "その他" || w.date < from) continue;
      for (const e of w.exercises) {
        if (e.exercise !== name) continue;
        const sets = e.sets.filter((x) => typeof x.reps === "number" && x.reps > 0);
        if (sets.length && (!found || w.date > found.date)) found = { date: w.date, sets };
      }
    }
    if (!found) continue;
    const date = found.date;
    const weekday = WEEKDAY_JA[new Date(`${date}T00:00:00Z`).getUTCDay()];
    const shown = found.sets.slice(0, 4).map((x) => `${typeof x.weightKg === "number" ? `${x.weightKg}kg` : "重量なし"}×${x.reps}回`).join("、");
    const others = [...new Set(all.filter((w) => w.date === date).flatMap((w) => w.exercises.map((e) => e.exercise)).filter((n) => n !== name))].slice(0, 4);
    out[name] = `最後に記録された日：${date.slice(5).replace("-", "/")}（${weekday}）\n${found.sets.length}セット：${shown}${found.sets.length > 4 ? " ほか" : ""}${others.length ? `\nこの日の、ほかの種目：${others.join("、")}` : ""}${name === "unknown exercise" ? "\n※時計で種目が選ばれないまま記録されたセットです。この日の器具から、思い当たる部位を選んでください。" : ""}`;
  }
  return out;
}

export interface Suggestions {
  /** The day the suggestions were made (YYYY-MM-DD). */
  madeOn: string;
  targets: TargetSuggestion[];
  goals: GoalSuggestion[];
  /** Short goal that was set automatically, if any. */
  autoSetShort: boolean;
  notes: string[];
  /** Exercises that need a muscle group chosen by hand. */
  unclassified: string[];
  /** Things to do by hand later, e.g. a new body composition measurement. */
  reminders?: string[];
}

const KEY = "suggest:latest";
const MIN_SETS = 10;
const MAX_SETS = 20;
const LEVEL_LABEL: Record<GoalLevel, string> = { long: "長期", mid: "中期", short: "短期" };
const evenUp = (n: number): number => Math.ceil(n / 2) * 2;

/** Weekly sets per group for the last 4 windows of 7 days ending today (newest first). */
export function weeklySetsByGroup(all: StoredWorkout[], today: string): Record<string, number[]> {
  const out: Record<string, number[]> = Object.fromEntries(EXPECTED_GROUPS.map((g) => [g, [] as number[]]));
  for (let i = 0; i < 4; i += 1) {
    const end = shiftDate(today, -7 * i);
    const start = shiftDate(end, -6);
    const week = all.filter((w) => w.date >= start && w.date <= end);
    for (const p of groupProgress(week, {})) out[p.group]!.push(p.setsSoFar);
  }
  return out;
}

export function suggestTargets(all: StoredWorkout[], today: string, targets: GroupTargets): { items: TargetSuggestion[]; notes: string[] } {
  const items: TargetSuggestion[] = [];
  const notes: string[] = [];
  const sets = weeklySetsByGroup(all, today);
  for (const group of EXPECTED_GROUPS) {
    const s = sets[group]!;
    const t = Number.isInteger(targets[group]) && targets[group]! > 0 ? targets[group]! : defaultTargetOf(group);
    if (s.every((n) => n === 0)) {
      notes.push(`${group}は、この4週間の記録がないため、目標セット数の提案はできません（ジムの記録は /report/log で入力できます）。`);
      continue;
    }
    if (s[0]! < t * 0.7 && s[1]! < t * 0.7 && t > MIN_SETS) {
      const to = Math.max(MIN_SETS, Math.min(t - 2, evenUp((s[0]! + s[1]!) / 2)));
      if (to < t) items.push({ group, from: t, to, reason: `直近2週が${s[1]}・${s[0]}セットで、目標${t}の7割に届いていません。続けられる量に下げます。` });
    } else if (s[0]! >= t && s[1]! >= t && s[2]! >= t && t < MAX_SETS) {
      const to = Math.min(MAX_SETS, t + 2);
      items.push({ group, from: t, to, reason: `直近3週とも目標${t}セットをやりきれています。筋肥大の目安（週${MIN_SETS}〜${MAX_SETS}セット）の範囲で、少し増やします。` });
    }
  }
  return { items, notes };
}

const hasActive = (goal: Goal | null | undefined, from: string): boolean => !!goal && !!goal.title && goal.endDate >= from;

export function suggestGoals(opts: {
  today: string;
  goals: Goals;
  targets: GroupTargets;
  sessionsPerWeek: number;
  body: BodyNow | null;
}): GoalSuggestion[] {
  const { today, goals, targets, body } = opts;
  const start = nextMondayAfter(today);
  const out: GoalSuggestion[] = [];
  const sessions = Math.max(2, Math.min(6, Math.round(opts.sessionsPerWeek) || 4));
  const targetLine = EXPECTED_GROUPS.map((g) => `${g}${Number.isInteger(targets[g]) && targets[g]! > 0 ? targets[g] : defaultTargetOf(g)}`).join("・");

  // a short goal is replaced only when it has ended or ends within a day or two, so a goal the person set for this week is never overwritten midweek
  if (!hasActive(goals.short, shiftDate(today, 2))) {
    // made midweek: from today to Sunday; made on a Sunday: next Monday's week
    const weekday = new Date(`${today}T00:00:00Z`).getUTCDay(); // 0 = Sunday
    const partial = weekday !== 0 && !hasActive(goals.short, today);
    const from = partial ? today : start;
    const to = partial ? shiftDate(today, 7 - weekday) : shiftDate(start, 6);
    out.push({
      level: "short",
      reason: partial ? "今週の残り（今日から日曜まで）の目標を、自動で設定します。" : "来週（月曜から日曜まで）の目標を、自動で設定します。",
      goal: { title: `${partial && weekday !== 1 ? "今週の残り：" : ""}週${sessions}回の筋トレと、各部位の目標セットの達成`, details: `部位ごとの週のセット数：${targetLine}`, startDate: from, endDate: to, sessionsPerWeek: sessions },
    });
  }
  if (!hasActive(goals.mid, start)) {
    out.push({
      level: "mid",
      reason: "4週間、今のペースを守り、重量・回数を少しずつ上げる目標です。",
      goal: { title: "4週間：週のペースを守り、重量・回数を更新する", details: `週${sessions}回、部位ごとの週のセット数（${targetLine}）をやりきる。回数が範囲の上限に届いた種目は、重量を上げる。`, startDate: start, endDate: shiftDate(start, 27), sessionsPerWeek: sessions },
    });
  }
  if (!hasActive(goals.long, start)) {
    const goal: Goal = { title: "6か月：筋肉量を増やし、体脂肪率を下げる", details: "筋トレを週のペースで続け、体重と体脂肪率の推移を見ながら、除脂肪体重（計算値）を増やす。", startDate: start, endDate: shiftDate(start, 181), sessionsPerWeek: sessions };
    let reason = "体組成のデータがないため、体重・体脂肪率の数値は入れていません。";
    const w = body?.weightKg;
    const f = body?.bodyFatPercent;
    if (typeof w === "number" && typeof f === "number" && f > 8) {
      const lean = w * (1 - f / 100);
      const fatTarget = Math.max(8, Math.round((f - 3) * 10) / 10);
      const weightTarget = Math.round((((lean + 2) / (1 - fatTarget / 100))) * 10) / 10;
      goal.targetWeightKg = weightTarget;
      goal.targetBodyFatPercent = fatTarget;
      goal.details += `（今：${w}kg・体脂肪率${f}% → 目標：除脂肪体重+2kg、体脂肪率${fatTarget}%）`;
      reason = `今の体重${w}kg・体脂肪率${f}%から、除脂肪体重を2kg増やし、体脂肪率を3ポイント下げた場合の数字です。`;
    }
    out.push({ level: "long", reason, goal });
  }
  return out;
}

export async function loadSuggestions(kv: KvLike): Promise<Suggestions | null> {
  try {
    const parsed = JSON.parse((await kv.get(KEY)) ?? "null") as Suggestions | null;
    return parsed && Array.isArray(parsed.targets) && Array.isArray(parsed.goals) ? parsed : null;
  } catch {
    return null;
  }
}

/** Works out the suggestions, sets a short goal automatically when none is active, and stores the rest for /report/suggest. */
export async function makeSuggestions(kv: KvLike, all: StoredWorkout[], today: string, body: BodyNow | null): Promise<Suggestions> {
  const [targets, goals] = [await loadGroupTargets(kv), await loadGoals(kv)];
  const { items, notes } = suggestTargets(all, today, targets);
  const weeks = weeklySessions(all, today);
  const bodyRecords = await loadBodyComps(kv);
  const latestRecord = bodyRecords[bodyRecords.length - 1];
  // with a high-accuracy measurement, the long goal comes from it (the home scale reads differently)
  const proposed = suggestGoals({ today, goals, targets, sessionsPerWeek: weeks, body }).map((g) => (g.level === "long" && latestRecord ? longGoalFromBodyComp(latestRecord, today, weeks) : g));
  let autoSetShort = false;
  const pending: GoalSuggestion[] = [];
  for (const g of proposed) {
    if (g.level === "short") {
      await saveGoals(kv, { ...goals, short: g.goal });
      autoSetShort = true;
    } else pending.push(g);
  }
  const result: Suggestions = { madeOn: today, targets: items, goals: pending, autoSetShort, notes, unclassified: unclassifiedExercises(all, today), reminders: [bodyCompReminder(await loadBodyComps(kv), today)].filter((x): x is string => Boolean(x)) };
  await kv.put(KEY, JSON.stringify(result));
  return result;
}

/** Average number of training days per week over the last 4 weeks (weeks with none are ignored, so a break does not pull it down). */
export function weeklySessions(all: StoredWorkout[], today: string): number {
  const counts: number[] = [];
  for (let i = 0; i < 4; i += 1) {
    const end = shiftDate(today, -7 * i);
    const start = shiftDate(end, -6);
    const days = new Set(all.filter((w) => w.date >= start && w.date <= end).map((w) => w.date));
    if (days.size) counts.push(days.size);
  }
  return counts.length ? counts.reduce((a, b) => a + b, 0) / counts.length : 4;
}

export async function applyTargetSuggestions(kv: KvLike, groups: string[]): Promise<number> {
  const s = await loadSuggestions(kv);
  if (!s) return 0;
  const targets = await loadGroupTargets(kv);
  let n = 0;
  for (const item of s.targets) {
    if (!groups.includes(item.group)) continue;
    if (item.to === defaultTargetOf(item.group)) delete targets[item.group];
    else targets[item.group] = item.to;
    n += 1;
  }
  await saveGroupTargets(kv, targets);
  await kv.put(KEY, JSON.stringify({ ...s, targets: s.targets.filter((t) => !groups.includes(t.group)) }));
  return n;
}

export async function applyGoalSuggestions(kv: KvLike, levels: GoalLevel[]): Promise<number> {
  const s = await loadSuggestions(kv);
  if (!s) return 0;
  const goals = await loadGoals(kv);
  let n = 0;
  for (const g of s.goals) {
    if (!levels.includes(g.level)) continue;
    goals[g.level] = g.goal;
    n += 1;
  }
  await saveGoals(kv, goals);
  await kv.put(KEY, JSON.stringify({ ...s, goals: s.goals.filter((g) => !levels.includes(g.level)) }));
  return n;
}

/** Sets the short goal for now (today to Sunday, or next week when today is Sunday), replacing the current short goal. Used by the "目標" button. */
export async function resetShortGoal(kv: KvLike, all: StoredWorkout[], today: string): Promise<Goal> {
  const goals = await loadGoals(kv);
  const targets = await loadGroupTargets(kv);
  const [made] = suggestGoals({ today, goals: { ...goals, short: null, mid: { title: "x", startDate: today, endDate: "9999-12-31" }, long: { title: "x", startDate: today, endDate: "9999-12-31" } }, targets, sessionsPerWeek: weeklySessions(all, today), body: null });
  const goal = made!.goal;
  await saveGoals(kv, { ...goals, short: goal });
  return goal;
}

/** The 6-month goal worked out from a high-accuracy body composition: body fat down to the "abs show" range while the muscle grows a little. */
export function longGoalFromBodyComp(record: BodyComp, today: string, sessionsPerWeek: number): GoalSuggestion {
  const start = nextMondayAfter(today);
  const toVisible = distanceToBodyFat({ ...record, leanMassKg: record.leanMassKg + 1 }, ABS_VISIBLE_PERCENT);
  const target = toVisible.targetWeightKg;
  const sessions = Math.max(2, Math.min(6, Math.round(sessionsPerWeek) || 4));
  return {
    level: "long",
    reason: `${record.date.replace(/-/g, "/")}の測定（体重${record.weightKg}kg・体脂肪率${record.bodyFatPercent}%・除脂肪量${record.leanMassKg}kg）から。除脂肪量を1kg増やし、体脂肪率${ABS_VISIBLE_PERCENT}%にすると、体重は約${target}kgです。`,
    goal: {
      title: `6か月：体脂肪率${ABS_VISIBLE_PERCENT}%前後まで下げ、筋肉を増やす`,
      details: `体重の目安は約${target}kg（脂肪を約${Math.round(Math.max(0, record.fatMassKg - (target - record.leanMassKg - 1)) * 10) / 10}kg減らし、筋肉を保ちながら少し増やす）。体脂肪率は、高精度の体組成計の測定で確認します（家の体重計とは、値がずれます）。腹筋が見える目安は${ABS_VISIBLE_PERCENT}%、割れ目がはっきりするのは12%前後です。`,
      startDate: start,
      endDate: shiftDate(start, 181),
      targetWeightKg: target,
      sessionsPerWeek: sessions,
    },
  };
}

/** Puts one goal proposal into the stored proposals (replacing one of the same level) so it can be adopted with a button. */
export async function addGoalSuggestion(kv: KvLike, today: string, suggestion: GoalSuggestion): Promise<void> {
  const current: Suggestions = (await loadSuggestions(kv)) ?? { madeOn: today, targets: [], goals: [], autoSetShort: false, notes: [], unclassified: [], reminders: [] };
  await kv.put(KEY, JSON.stringify({ ...current, goals: [...current.goals.filter((g) => g.level !== suggestion.level), suggestion] }));
}

/** Removes one proposal without adopting it ("見送り"). It may come back in a later week if it still applies. */
export async function dismissSuggestion(kv: KvLike, kind: "target" | "goal", key: string): Promise<boolean> {
  const s = await loadSuggestions(kv);
  if (!s) return false;
  const targets = kind === "target" ? s.targets.filter((t) => t.group !== key) : s.targets;
  const goals = kind === "goal" ? s.goals.filter((g) => g.level !== key) : s.goals;
  const changed = targets.length !== s.targets.length || goals.length !== s.goals.length;
  if (changed) await kv.put(KEY, JSON.stringify({ ...s, targets, goals }));
  return changed;
}

/** The lines added to the weekly report. Empty when there is nothing to propose. */
export function renderSuggestions(s: Suggestions | null): string {
  if (!s) return "";
  const lines: string[] = [];
  for (const t of s.targets) lines.push(`・${t.group}の週セット数：${t.from}→${t.to}（${t.reason}）`);
  for (const g of s.goals) lines.push(`・${LEVEL_LABEL[g.level]}目標の案「${g.goal.title}」（${g.goal.startDate.slice(5).replace("-", "/")}〜${g.goal.endDate.slice(5).replace("-", "/")}）`);
  if (s.autoSetShort) lines.push("・短期目標は、来週分を自動で設定しました。");
  const todo = [...(s.unclassified ?? []).map((n) => `・種目「${n}」の部位が、まだ決まっていません。`), ...(s.reminders ?? [])];
  if (!lines.length && !todo.length) return "";
  const out: string[] = [];
  if (lines.length) out.push("■AIからの提案", ...lines);
  if (todo.length) out.push(...(out.length ? [""] : []), "■設定のお願い", ...todo);
  out.push("・どちらも /report/suggest で、ボタンか選択だけで済みます。押さなければ、今の設定のままです。");
  return out.join("\n");
}

// ---- END OF auto-suggest.ts ----