/**
 * Weekly training report: the parts that do not talk to Garmin.
 *
 *  - a small store of finished workouts (exercise, reps, weight per set) in KV,
 *  - the weight-up rules (double progression), applied in code so they are the same every week,
 *  - weekly volume per muscle group,
 *  - the prompt for the AI (Gemini or Claude) and a plain-text report used if the AI is unavailable.
 */

import { ladderFor, levelAbove } from "./machine-ladder";

// ---------------------------------------------------------------- Types

export interface KvLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
}

export interface SetEntry {
  reps: number | null;
  weightKg: number | null;
  durationSec: number | null;
  restSec: number | null;
}
export interface StoredExercise {
  exercise: string;
  category: string | null;
  sets: SetEntry[];
}
export interface StoredWorkout {
  activityId: string;
  /** "YYYY-MM-DD" in Japan time. */
  date: string;
  /** The activity's name on the watch, e.g. "胸" or "二頭筋・前腕". Used as the muscle group. */
  name: string;
  exercises: StoredExercise[];
  /** "manual" = typed in by the person (gym machines etc.); otherwise read from the watch. */
  source?: "garmin" | "manual";
  /** true = the person corrected some reps or weights by hand; a re-read from Garmin must not overwrite it. */
  edited?: boolean;
  /** Set when a gym session was split by muscle group (see splitMixedWorkouts). */
  venue?: "gym" | "home";
}

export interface ExerciseSetting {
  /** "restpause" = the sets are broken by short pauses, so the reps are not straight sets. */
  style?: "straight" | "restpause";
  repMin?: number;
  repMax?: number;
  /** Smallest weight step in kg (dumbbells with 1 kg steps: 1). */
  incrementKg?: number;
  /** Heaviest weight of a machine (the end of its weight stack). At this weight no weight-up is advised. */
  maxWeightKg?: number;
  /** The person agreed to go heavier from this weight: not asked again until the weight is higher. */
  raiseOkKg?: number;
  /** The person said the machine can still go heavier at this weight: not asked again until the weight is higher. */
  maxCheckedKg?: number;
  /** Straight sets, but the weight stays until this date (the person is still learning the movement). "YYYY-MM-DD". */
  holdUntil?: string;
  /** The person confirmed that the rising light sets at the start are warm-ups (they are found by the rule in detectWarmups, per session). */
  wuAsked?: boolean;
  /** 0 = no warm-up sets for this exercise (nothing is skipped). Not set = found automatically. */
  warmupSets?: number;
  /** How many sessions in a row (at the same weight) must reach the top of the rep range before the weight goes up (1 to 4). Not set = DEFAULT_CONFIRM_SESSIONS. */
  confirmSessions?: number;
  /** The day the exercise went from rest-pause to straight sets ("YYYY-MM-DD"): older reps include the ones added after a pause, so they are not judged. */
  straightSince?: string;
  /** The first day of a changed form, such as a fuller range of motion ("YYYY-MM-DD"): older reps are kept, but not compared with the new ones. */
  formSince?: string;
}

/** The day from which the reps of an exercise can be compared with each other ("" = all of them). */
export function comparableSince(setting: ExerciseSetting | undefined): string {
  const [a, b] = [setting?.straightSince ?? "", setting?.formSince ?? ""];
  return a > b ? a : b;
}

/** A weight-up needs this many sessions in a row at the same weight with every set at the top of the rep range (so a weight that was just raised is confirmed first). */
export const DEFAULT_CONFIRM_SESSIONS = 2;
/** A weight step up to this share of the weight is small: the first set then decides about the weight-up (1 kg from 20 kg). */
export const SMALL_STEP_RATIO = 0.05;
/** Reps to spare above the lower limit that the weakest set must be expected to keep after the step. */
export const SMALL_STEP_MARGIN = 0.5;
export type ExerciseSettings = Record<string, ExerciseSetting>;

export const DEFAULT_REP_MIN = 8;
export const DEFAULT_REP_MAX = 12;
export const DEFAULT_INCREMENT_KG = 1;
/** Machine at its heaviest setting: the weight cannot go up, so the reps are stretched up to here. */
export const MACHINE_MAX_REP_TOP = 20;

/**
 * Target rep range by kind of exercise. Hypertrophy is similar across about 5 to 30 reps when sets end near failure (Schoenfeld 2017, Lopez 2021),
 * so the range is chosen for how safely and how close to failure the exercise can be done: heavy compound lifts lower, single-joint and machine work higher.
 * The arms are the exception: with straight sets the reps fall quickly from set to set, so dumbbell curls and lying extensions start lower.
 */
export function defaultRepRange(name: string): [number, number] {
  if (/リバース.*カール|リストカール/.test(name)) return [12, 20];
  if (/バイセプス|ハンマー|プリーチャー|ダンベル.*カール/.test(name)) return [8, 12];
  if (/プルオーバー/.test(name)) return [10, 15];
  if (/ライイング.*トライセプス/.test(name)) return [8, 12];
  if (/(ウェイト|加重).*クランチ|ツイスト|サイドベンド|チョップ/.test(name)) return [10, 15];
  if (/カーフ|腹|クランチ|プランク|アブドミナル|レッグレイズ|シュラッグ/.test(name)) return [15, 25];
  if (/エクステンション|カール|レイズ|フライ|ペック|アダクション|アブダクション|プッシュダウン|キックバック|フェイスプル/.test(name)) return [10, 15];
  if (/プレス|スクワット|デッドリフト|ロー|プルダウン|ラット|懸垂|プルアップ|ディップ|ベンチ|ランジ/.test(name)) return [6, 10];
  return [DEFAULT_REP_MIN, DEFAULT_REP_MAX];
}
export interface ExerciseProfile {
  kind: "raise" | "isolation" | "compound" | "core" | "other";
  /** Short label for the screens. */
  label: string;
  /** What to keep in mind for this exercise when judging the sets. */
  note: string;
}

/** What kind of exercise this is: it decides the rep range and how the sets are judged. */
export function exerciseProfile(name: string): ExerciseProfile {
  if (/サイドレイズ|ラテラル|フロントレイズ|リアレイズ|リアデルト/.test(name)) {
    return { kind: "raise", label: "レイズ（三角筋の単関節）", note: "軽い重量でも効く種目です。反動を使わず、1kgずつ上げます。回数の範囲（重量アップの境目）は、種目の設定で、種目ごとに変えられます。" };
  }
  if (/カーフ|腹|クランチ|プランク|アブドミナル|レッグレイズ|シュラッグ/.test(name)) return { kind: "core", label: "腹・ふくらはぎなど（高回数向き）", note: "15〜25回の高回数が向く部位です。可動域とコントロールを優先します。" };
  if (/エクステンション|カール|フライ|ペック|プッシュダウン|キックバック|フェイスプル|アダクション|アブダクション/.test(name)) return { kind: "isolation", label: "単関節（アイソレーション）", note: "設定した回数の範囲で、フォームを保てる重量で行います。" };
  if (/プレス|スクワット|デッドリフト|ロー|プルダウン|ラット|懸垂|プルアップ|ディップ|ベンチ|ランジ/.test(name)) return { kind: "compound", label: "多関節（コンパウンド）", note: "6〜10回の範囲で、重量を伸ばす中心の種目です。重量アップを優先します。" };
  return { kind: "other", label: "その他", note: "" };
}

export const EXPECTED_GROUPS = ["胸", "背中", "肩", "脚", "二頭筋", "三頭筋", "腹"];

// ---------------------------------------------------------------- Workout store

const INDEX_KEY = "workouts:index";
const SETTINGS_KEY = "exercise:settings";
const KEEP_DAYS = 400;

const round = (value: number, digits = 1): number => Math.round(value * 10 ** digits) / 10 ** digits;

/** Drops sets with no reps (accidental taps) and exercises the watch could not name. */
export function cleanWorkout(workout: StoredWorkout): { workout: StoredWorkout; removedSets: number } {
  let removedSets = 0;
  const exercises: StoredExercise[] = [];
  for (const exercise of workout.exercises) {
    const sets = exercise.sets.filter((s) => typeof s.reps === "number" && s.reps > 0);
    removedSets += exercise.sets.length - sets.length;
    if (!sets.length) continue;
    if (/^category \d+/.test(exercise.exercise) || exercise.exercise === "unknown exercise") {
      removedSets += sets.length;
      continue;
    }
    exercises.push({ ...exercise, sets });
  }
  return { workout: { ...workout, exercises }, removedSets };
}

export async function saveWorkout(kv: KvLike, workout: StoredWorkout): Promise<void> {
  await kv.put(`workout:${workout.activityId}`, JSON.stringify(workout), { expirationTtl: KEEP_DAYS * 86400 });
  const index = await loadIndex(kv);
  const next = [...index.filter((e) => e.id !== workout.activityId), { id: workout.activityId, date: workout.date }]
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, 600);
  await kv.put(INDEX_KEY, JSON.stringify(next), { expirationTtl: KEEP_DAYS * 86400 });
}

async function loadIndex(kv: KvLike): Promise<{ id: string; date: string }[]> {
  try {
    const parsed = JSON.parse((await kv.get(INDEX_KEY)) ?? "[]") as { id: string; date: string }[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export async function loadWorkout(kv: KvLike, activityId: string): Promise<StoredWorkout | null> {
  try {
    return JSON.parse((await kv.get(`workout:${activityId}`)) ?? "null") as StoredWorkout | null;
  } catch {
    return null;
  }
}

/** A short text that changes when the date, name, exercises, weights or reps change. Used to see whether an edit reached us. */
export function workoutFingerprint(workout: StoredWorkout): string {
  const body = workout.exercises
    .map((e) => `${e.exercise}:${e.sets.map((s) => `${s.weightKg ?? "-"}x${s.reps ?? "-"}`).join(",")}`)
    .join("|");
  return `${workout.date}#${workout.name}#${body}`;
}

export async function hasWorkout(kv: KvLike, activityId: string): Promise<boolean> {
  return (await loadIndex(kv)).some((e) => e.id === activityId);
}

/** The ids of all stored workouts (one read). */
export async function savedIds(kv: KvLike): Promise<Set<string>> {
  return new Set((await loadIndex(kv)).map((e) => e.id));
}

/** Stored workouts from `sinceDate` on (inclusive), oldest first. */
export async function loadWorkouts(kv: KvLike, sinceDate: string): Promise<StoredWorkout[]> {
  const ids = (await loadIndex(kv)).filter((e) => e.date >= sinceDate);
  const loaded = await Promise.all(
    ids.map(async (e) => {
      try {
        return JSON.parse((await kv.get(`workout:${e.id}`)) ?? "null") as StoredWorkout | null;
      } catch {
        return null;
      }
    }),
  );
  return loaded.filter((w): w is StoredWorkout => w !== null).sort((a, b) => a.date.localeCompare(b.date) || a.activityId.localeCompare(b.activityId));
}

export async function loadExerciseSettings(kv: KvLike): Promise<ExerciseSettings> {
  try {
    const parsed = JSON.parse((await kv.get(SETTINGS_KEY)) ?? "{}") as ExerciseSettings;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export async function saveExerciseSettings(kv: KvLike, settings: ExerciseSettings): Promise<void> {
  const before = await loadExerciseSettings(kv);
  const today = new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10); // Japan time
  const next: ExerciseSettings = {};
  for (const [name, setting] of Object.entries(settings)) {
    const { straightSince: given, formSince: givenForm, ...rest } = setting;
    const form = givenForm ?? before[name]?.formSince;
    const since = rest.style === "restpause" ? undefined : before[name]?.style === "restpause" ? today : (given ?? before[name]?.straightSince);
    next[name] = { ...rest, ...(since ? { straightSince: since } : {}), ...(form ? { formSince: form } : {}) };
  }
  // the settings page leaves out an exercise whose row is empty: keep the day of the change for it
  for (const [name, old] of Object.entries(before)) {
    const since = old.style === "restpause" ? today : old.straightSince;
    if (!next[name] && (since || old.formSince)) next[name] = { ...(since ? { straightSince: since } : {}), ...(old.formSince ? { formSince: old.formSince } : {}) };
  }
  await kv.put(SETTINGS_KEY, JSON.stringify(next));
}

const RANGES_RESET_KEY = "exercise:ranges-reset";

/**
 * Puts the rep range of every exercise back to the recommended one, once (asked for by the person when all sets became straight sets). The ranges
 * saved before are kept under the same key. Everything else (holds, machine limits, answers) stays. Returns how many were changed, or null when done before.
 */
export async function resetRepRangesOnce(kv: KvLike): Promise<number | null> {
  if ((await kv.get(RANGES_RESET_KEY)) !== null) return null;
  const settings = await loadExerciseSettings(kv);
  const old: Record<string, { repMin?: number; repMax?: number }> = {};
  const next: ExerciseSettings = {};
  for (const [name, { repMin, repMax, ...rest }] of Object.entries(settings)) {
    if (repMin !== undefined || repMax !== undefined) old[name] = { repMin, repMax };
    next[name] = rest;
  }
  await kv.put(RANGES_RESET_KEY, JSON.stringify(old));
  if (Object.keys(old).length) await saveExerciseSettings(kv, next);
  return Object.keys(old).length;
}

const PULLUP_FORM_KEY = "exercise:pullup-form";

/**
 * Marks, once, that pull-ups are done over the full range from 2026-12-28 (asked for by the person): the reps up to 12/27 stopped short of straight
 * elbows, so they are not the mark to beat. Returns true when it was marked now.
 */
export async function markPullupFormOnce(kv: KvLike): Promise<boolean> {
  if ((await kv.get(PULLUP_FORM_KEY)) !== null) return false;
  const settings = await loadExerciseSettings(kv);
  await saveExerciseSettings(kv, { ...settings, プルアップ: { ...settings["プルアップ"], formSince: "2026-12-28" } });
  await kv.put(PULLUP_FORM_KEY, "1");
  return true;
}

// ---------------------------------------------------------------- Warm-up sets

/**
 * How many sets at the start of an exercise look like warm-ups: lighter sets in rising order (each at most 88% of the heaviest weight of the
 * session), followed by at least two sets at about the heaviest weight. At most 3. Weights that are close together (11 kg, 11 kg, 12 kg) are
 * working sets, not warm-ups. Returns the number of leading entries (in the order of `sets`) to skip.
 */
export function detectWarmups(sets: SetEntry[]): number {
  const valid = sets.map((s, i) => ({ i, kg: s.weightKg, ok: typeof s.reps === "number" && s.reps > 0 && typeof s.weightKg === "number" && s.weightKg > 0 })).filter((s) => s.ok);
  if (valid.length < 3) return 0;
  const top = Math.max(...valid.map((s) => s.kg as number));
  let n = 0;
  let last = 0;
  for (const s of valid) {
    const kg = s.kg as number;
    if (kg > top * 0.88 || kg < last || n >= 3) break;
    n++;
    last = kg;
  }
  if (n === 0) return 0;
  const rest = valid.slice(n).filter((s) => (s.kg as number) >= top * 0.9);
  return rest.length >= 2 ? n : 0;
}

/** The number of warm-up entries to skip for one exercise: the person's setting (0 = none), else the automatic finding. */
export function warmupCount(sets: SetEntry[], setting: ExerciseSetting | undefined): number {
  if (setting?.warmupSets !== undefined) return setting.warmupSets <= 0 ? 0 : Math.min(setting.warmupSets, 3);
  return detectWarmups(sets);
}

/** A copy of the workouts without the warm-up sets (and without exercises that had nothing else). */
export function stripWarmups(workouts: StoredWorkout[], settings: ExerciseSettings): StoredWorkout[] {
  return workouts.map((w) => ({
    ...w,
    exercises: w.exercises.map((e) => {
      const n = warmupCount(e.sets, settings[e.exercise]);
      if (!n) return e;
      let skipped = 0;
      const sets = e.sets.filter((s) => {
        if (skipped < n && typeof s.reps === "number" && s.reps > 0 && typeof s.weightKg === "number" && s.weightKg > 0) {
          skipped++;
          return false;
        }
        return true;
      });
      return { ...e, sets };
    }),
  }));
}

// ---------------------------------------------------------------- Exercise names: one exercise under two names

/** Maps a name the watch left as a category ("lateral raise") to the exercise it really is. Keys are lower case, without "#2". */
export type ExerciseAliases = Record<string, string>;

/** Used until the person saves their own list on the exercises page. */
export const DEFAULT_EXERCISE_ALIASES: ExerciseAliases = {
  "bench press": "ダンベル・ベンチプレス",
  flye: "インクライン・ダンベルフライ",
  "lateral raise": "ダンベル・サイドレイズ",
  "triceps extension": "ダンベル・ライイング・トライセプスエクステンション",
};

const ALIASES_KEY = "exercise:aliases";

export const aliasKey = (name: string): string => name.trim().toLowerCase().replace(/\s*#\d+$/, "").replace(/\s+/g, " ");

export async function loadAliases(kv: KvLike): Promise<ExerciseAliases> {
  try {
    const raw = await kv.get(ALIASES_KEY);
    if (raw === null || raw === undefined) return { ...DEFAULT_EXERCISE_ALIASES };
    const parsed = JSON.parse(raw) as ExerciseAliases;
    return parsed && typeof parsed === "object" ? parsed : { ...DEFAULT_EXERCISE_ALIASES };
  } catch {
    return { ...DEFAULT_EXERCISE_ALIASES };
  }
}

export async function saveAliases(kv: KvLike, aliases: ExerciseAliases): Promise<void> {
  await kv.put(ALIASES_KEY, JSON.stringify(aliases));
}

/** Reads lines such as "lateral raise = ダンベル・サイドレイズ" (also ＝ or →). */
export function parseAliasLines(text: string): { aliases: ExerciseAliases; errors: string[] } {
  const aliases: ExerciseAliases = {};
  const errors: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const m = /^(.{1,60}?)\s*(?:=|＝|→|->)\s*(.{1,60})$/.exec(line);
    const from = m ? aliasKey(m[1]!) : "";
    const to = m ? m[2]!.trim() : "";
    if (!from || !to || from === aliasKey(to)) errors.push(line.slice(0, 60));
    else aliases[from] = to;
  }
  return { aliases, errors };
}

/** Renames the exercises by the aliases and merges those that now share a name (their sets are put together, in order). */
export function applyAliases(workouts: StoredWorkout[], aliases: ExerciseAliases): StoredWorkout[] {
  return workouts.map((w) => {
    const merged: StoredExercise[] = [];
    for (const e of w.exercises) {
      const name = aliases[aliasKey(e.exercise)] ?? e.exercise;
      const same = merged.find((m) => m.exercise === name);
      if (same) same.sets.push(...e.sets);
      else merged.push({ ...e, exercise: name, sets: [...e.sets] });
    }
    return { ...w, exercises: merged };
  });
}

// ---------------------------------------------------------------- Muscle group of each exercise (for sessions that mix groups, e.g. a gym menu)

export type GroupOverrides = Record<string, string>;
const GROUP_OVERRIDES_KEY = "exercise:groups";

/** Words in a Japanese exercise name that point to a muscle group. Checked in this order. */
const NAME_RULES: [RegExp, string][] = [
  [/トライセプス|プレスダウン|キックバック|フレンチ|triceps/i, "三頭筋"],
  [/腹|クランチ|シットアップ|レッグレイズ|プランク|アブローラー|アブドミナル|crunch|sit ?up|plank|leg raise/i, "腹"],
  [/レッグ|スクワット|ランジ|カーフ|ヒップ|アブダクション|アダクション|ハムストリング|大腿|臀|デッドリフト|squat|lunge|calf|leg|hip|deadlift/i, "脚"],
  [/カール|ハンマー|プリーチャー|バイセプス|curl|biceps/i, "二頭筋"],
  [/ラット|プルダウン|ローイング|ロー(?![テラ])|懸垂|チンニング|プルアップ|ハイパーエクステンション|バックエクステンション|シュラッグ|背|pull ?up|row|shrug/i, "背中"],
  // raises first: "インクライン・ダンベル・サイドレイズ" is a shoulder exercise, not a chest one
  [/サイドレイズ|ラテラル|フロントレイズ|リアレイズ|リアデルト|lateral|front raise|rear delt/i, "肩"],
  [/インクライン|デクライン|ベンチ|チェスト|ペック|フライ|プッシュアップ|腕立|ディップス|bench|flye|fly|push ?up|chest/i, "胸"],
  [/ショルダー|サイドレイズ|ラテラル|フロントレイズ|リアレイズ|リアデルト|アーノルド|アップライト|shoulder|lateral|raise/i, "肩"],
];

/** Garmin's own exercise categories (English names kept in `category`). */
const CATEGORY_GROUPS: Record<string, string> = {
  "bench press": "胸", flye: "胸", "push up": "胸",
  "shoulder press": "肩", "lateral raise": "肩", "shoulder stability": "肩", shrug: "背中",
  curl: "二頭筋", "triceps extension": "三頭筋",
  row: "背中", "pull up": "背中", hyperextension: "背中", deadlift: "脚",
  squat: "脚", lunge: "脚", "leg curl": "脚", "calf raise": "脚", "hip raise": "脚", "hip stability": "脚", "hip swing": "脚",
  crunch: "腹", "sit up": "腹", "leg raise": "腹", plank: "腹", core: "腹",
};

/** The muscle group of an exercise: the person's own setting first, then the name, then Garmin's category, else "その他". */
export function groupOfExercise(name: string, category: string | null, overrides: GroupOverrides = {}): string {
  const own = overrides[aliasKey(name)];
  if (own && MANUAL_GROUPS.includes(own)) return own;
  for (const [re, group] of NAME_RULES) if (re.test(name)) return group;
  const byCategory = category ? CATEGORY_GROUPS[category.toLowerCase()] : undefined;
  return byCategory ?? "その他";
}

const GROUP_WORDS = ["胸", "背中", "肩", "脚", "足", "二頭筋", "三頭筋", "腹"];
const isGymName = (name: string): boolean => /ジム|体育館|gym/i.test(name);

/**
 * A session whose name does not say a muscle group (a gym menu such as "体育館", or the watch's default name) is split into one
 * session per muscle group, each exercise going to its own group. Sets of one exercise done in different moments are already one
 * exercise here, so doing the machines in any order gives the same result. Sessions named for a group ("胸") are left as they are.
 */
export function splitMixedWorkouts(workouts: StoredWorkout[], overrides: GroupOverrides = {}): StoredWorkout[] {
  const out: StoredWorkout[] = [];
  for (const w of workouts) {
    if (w.source === "manual" && !w.exercises.length) continue; // a manual entry that was undone
    // a name with one group ("胸") is left as it is; a name with two or more ("胸・三頭筋") is split like a mixed session, each exercise going to its own group
    const named = new Set(GROUP_WORDS.filter((g) => w.name.includes(g)).map((g) => (g === "足" ? "脚" : g)));
    if (named.size === 1 || w.source === "manual") {
      out.push(w);
      continue;
    }
    const byGroup = new Map<string, StoredExercise[]>();
    for (const e of w.exercises) {
      const group = groupOfExercise(e.exercise, e.category, overrides);
      byGroup.set(group, [...(byGroup.get(group) ?? []), e]);
    }
    if (!byGroup.size) {
      out.push(w);
      continue;
    }
    for (const [group, exercises] of byGroup) {
      out.push({ ...w, activityId: `${w.activityId}#${group}`, name: group, exercises, venue: isGymName(w.name) ? "gym" : w.venue });
    }
  }
  return out;
}

export async function loadGroupOverrides(kv: KvLike): Promise<GroupOverrides> {
  try {
    const parsed = JSON.parse((await kv.get(GROUP_OVERRIDES_KEY)) ?? "{}") as GroupOverrides;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export async function saveGroupOverrides(kv: KvLike, overrides: GroupOverrides): Promise<void> {
  await kv.put(GROUP_OVERRIDES_KEY, JSON.stringify(overrides));
}

/** Reads lines such as "ラットプルダウン = 背中". */
export function parseGroupLines(text: string): { overrides: GroupOverrides; errors: string[] } {
  const overrides: GroupOverrides = {};
  const errors: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const m = /^(.{1,60}?)\s*(?:=|＝|→|->)\s*(.{1,10})$/.exec(line);
    const name = m ? aliasKey(m[1]!) : "";
    const group = m ? m[2]!.trim() : "";
    if (!name || !MANUAL_GROUPS.includes(group)) errors.push(line.slice(0, 60));
    else overrides[name] = group;
  }
  return { overrides, errors };
}

/** The stored workouts since a date, with exercise names unified by the aliases. */
/** Named and split by muscle group, warm-up sets still in (used to find the warm-ups and to ask about them). */
export async function loadWorkoutsNamedAll(kv: KvLike, sinceDate: string): Promise<StoredWorkout[]> {
  return splitMixedWorkouts(applyAliases(await loadWorkouts(kv, sinceDate), await loadAliases(kv)), await loadGroupOverrides(kv));
}

/** The same without warm-up sets: every analysis, plan weight and weight-up advice works on working sets only. */
export async function loadWorkoutsNamed(kv: KvLike, sinceDate: string): Promise<StoredWorkout[]> {
  return stripWarmups(await loadWorkoutsNamedAll(kv, sinceDate), await loadExerciseSettings(kv));
}

/** Every exercise name seen in the stored workouts (for the settings page). */
export async function knownExercises(kv: KvLike, sinceDate: string): Promise<string[]> {
  const names = new Set<string>();
  for (const w of await loadWorkoutsNamed(kv, sinceDate)) for (const e of cleanWorkout(w).workout.exercises) names.add(e.exercise);
  return [...names].sort((a, b) => a.localeCompare(b, "ja"));
}

// ---------------------------------------------------------------- Weight-up rules

export type Action = "increase" | "add_reps" | "hold" | "hold_restpause" | "check_load" | "machine_max" | "hold_weight";

export interface ExerciseAdvice {
  exercise: string;
  group: string;
  lastDate: string;
  lastSets: string;
  previous: string | null;
  style: "straight" | "restpause";
  repRange: [number, number];
  action: Action;
  currentWeightKg: number | null;
  nextWeightKg: number | null;
  target: string;
  reason: string;
  /** The load is at the end of the machine's stack (or the heaviest dumbbells): it cannot go up. */
  atLimit?: boolean;
}

/** "12kg x 12/12/10, 15kg x 12/12" - sets with the same weight are grouped in the order done. */
export function describeSets(sets: SetEntry[]): string {
  const parts: { weight: number | null; reps: number[] }[] = [];
  for (const s of sets) {
    const last = parts[parts.length - 1];
    if (last && last.weight === s.weightKg) last.reps.push(s.reps ?? 0);
    else parts.push({ weight: s.weightKg, reps: [s.reps ?? 0] });
  }
  return parts.map((p) => `${p.weight === null || p.weight === 0 ? "自重" : `${p.weight}kg`}×${p.reps.join("/")}`).join(", ");
}

export function workingWeight(sets: SetEntry[]): number | null {
  const counts = new Map<number, number>();
  for (const s of sets) {
    const w = s.weightKg ?? 0;
    counts.set(w, (counts.get(w) ?? 0) + 1);
  }
  let best: number | null = null;
  let bestCount = 0;
  for (const [weight, count] of counts) {
    if (count > bestCount || (count === bestCount && best !== null && weight > best)) {
      best = weight;
      bestCount = count;
    }
  }
  return best === null || best === 0 ? null : best;
}

export function repsAt(sets: SetEntry[], weight: number | null): number[] {
  return sets.filter((s) => (s.weightKg ?? 0) === (weight ?? 0)).map((s) => s.reps ?? 0);
}

/** One recommendation per exercise, from the most recent session of that exercise. */
/** The heaviest dumbbells at home (the adjustable pair of 3 to 40 kg, per hand). */
export const HOME_DUMBBELL_MAX_KG = 40;

export function adviseExercises(workouts: StoredWorkout[], settings: ExerciseSettings, asOf?: string): ExerciseAdvice[] {
  const today = asOf ?? workouts.reduce((latest, w) => (w.date > latest ? w.date : latest), "");
  const sessions = new Map<string, { date: string; group: string; sets: SetEntry[] }[]>();
  for (const raw of workouts) {
    const { workout } = cleanWorkout(raw);
    for (const exercise of workout.exercises) {
      const list = sessions.get(exercise.exercise) ?? [];
      list.push({ date: workout.date, group: workout.name, sets: exercise.sets });
      sessions.set(exercise.exercise, list);
    }
  }

  // exercises done at the gym (typed in by hand or recorded there): only those can be on a machine's weight stack
  const machineNames = new Set<string>();
  for (const raw of workouts) if (raw.source === "manual" || raw.venue === "gym") for (const e of cleanWorkout(raw).workout.exercises) machineNames.add(e.exercise);

  const result: ExerciseAdvice[] = [];
  for (const [name, every] of sessions) {
    const since = comparableSince(settings[name]);
    const straight = since ? every.filter((s) => s.date >= since) : every;
    const list = straight.length ? straight : every.slice(-1);
    const last = list[list.length - 1]!;
    const previous = list.length > 1 ? list[list.length - 2]! : null;
    const setting = settings[name] ?? {};
    const style = setting.style ?? "straight";
    const [defaultMin, defaultMax] = defaultRepRange(name);
    const repMin = setting.repMin ?? defaultMin;
    const repMax = setting.repMax ?? defaultMax;
    const weight = workingWeight(last.sets);
    // a gym machine with a known weight stack: the weight-up is the next level, and the top level is its limit
    const ladder = machineNames.has(name) ? ladderFor(name, weight) : null;
    const stackUp = ladder && weight !== null ? levelAbove(ladder, weight) : null;
    const step = setting.incrementKg ?? (stackUp !== null && weight !== null ? round(stackUp - weight, 2) : DEFAULT_INCREMENT_KG);
    // the heaviest home dumbbells (the second pair) are 40 kg each: above that the load cannot go up, so the reps are stretched like on a machine at its limit
    const cap = setting.maxWeightKg ?? (ladder ? ladder[ladder.length - 1] : /ダンベル/.test(name) ? HOME_DUMBBELL_MAX_KG : undefined);
    const limitName = setting.maxWeightKg !== undefined || ladder ? "マシン" : "ダンベル";
    const reps = repsAt(last.sets, weight);
    const fewest = Math.min(...reps);
    const allAtTop = reps.length >= 2 && reps.every((r) => r >= repMax);
    // the sessions before the last one must have been at the top as well, at the same weight (bodyweight: no weight to confirm)
    const confirm = Math.max(1, Math.min(4, Math.round(setting.confirmSessions ?? DEFAULT_CONFIRM_SESSIONS)));
    const before = list.slice(-confirm, -1);
    const confirmed =
      weight === null ||
      confirm <= 1 ||
      (before.length === confirm - 1 &&
        before.every((s) => {
          const r = repsAt(s.sets, weight);
          return workingWeight(s.sets) === weight && r.length >= 2 && r.every((x) => x >= repMax);
        }));

    // Sets taken close to failure lose reps from set to set, so "every set at the top" comes very late. Where the step is small, the first set decides:
    // at the top in the sessions to confirm, while the weakest set of any of them would still reach the lower limit with the next weight.
    const stepped = weight === null ? null : setting.incrementKg === undefined && stackUp !== null ? stackUp : round(weight + step, 2);
    const smallStep = weight !== null && stepped !== null && stepped > weight && stepped - weight <= weight * SMALL_STEP_RATIO + 1e-9 && !(cap !== undefined && weight >= cap);
    const judged = list.slice(-Math.max(2, confirm));
    const firstSetReady =
      smallStep &&
      judged.length >= Math.max(2, confirm) &&
      judged.every((s) => {
        const r = repsAt(s.sets, weight);
        return workingWeight(s.sets) === weight && r.length >= 2 && r[0]! >= repMax && (weight! / stepped!) * (30 + Math.min(...r)) - 30 >= repMin + SMALL_STEP_MARGIN;
      });

    let action: Action;
    let next: number | null = weight;
    let target: string;
    let reason: string;

    if (style === "restpause") {
      action = "hold_restpause";
      target = `ストレートで全セット${repMax}回`;
      reason = `レストポーズ種目のため、連続で何回できたか分かりません。重量は据え置き。小休止なしで全セット${repMax}回に届いたら、+${step}kgにします。`;
    } else if (!straight.length) {
      action = "hold";
      target = "同じ重量で、続けてできた回数を記録";
      reason =
        since === setting.formSince
          ? "フォームを変えてからの記録がまだないため、判定を休んでいます。前の回数は、可動域が違うので比べません。"
          : "ストレートに変えてからの記録がまだないため、判定を休んでいます。前の回数には、小休止のあとの回数が含まれています。";
    } else if (setting.holdUntil && setting.holdUntil >= today && weight !== null) {
      action = "hold_weight";
      target = `${repMax}回を、フォームと可動域を整えながら`;
      reason = `${setting.holdUntil.slice(5).replace("-", "/")}まで、重量を据え置く設定です（慣れるまで）。回数を安定させ、動作をゆっくり、可動域を広く、を意識します。`;
    } else if (weight !== null && cap !== undefined && weight >= cap && reps.length >= 2 && fewest >= repMin && !(reps.every((r) => r >= Math.max(repMax, MACHINE_MAX_REP_TOP)))) {
      // The weight cannot go up: stretch the reps (limited loads work for growth up to about 30 reps when sets end near failure)
      const top = Math.max(repMax, MACHINE_MAX_REP_TOP);
      action = "add_reps";
      target = `全セット${top}回（最少は${fewest}回）`;
      reason = `${limitName}の上限（${cap}kg）のため、重量ではなく回数を伸ばします。余力0〜2回まで追い込む前提で、全セット${top}回を目指します。`;
    } else if (allAtTop && weight !== null && cap !== undefined && weight >= cap) {
      action = "machine_max";
      target = `${weight}kgのまま、1回ごとの質を上げる`;
      reason = `${limitName}の上限（${cap}kg）で、全${reps.length}セットが${Math.max(repMax, MACHINE_MAX_REP_TOP)}回以上です。次のどれかで負荷を上げます：下ろす動作を3〜4秒かける／伸ばしきった位置で1秒止める／片脚（片腕）ずつ行う／セット間の休憩を短くする／レストポーズで追い込む／セット数を1つ増やす。`;
    } else if (firstSetReady && !(allAtTop && confirmed)) {
      action = "increase";
      next = stepped;
      target = `${repMin}〜${repMax}回`;
      reason = `1セット目が${judged.length}回続けて上限${repMax}回に届き、${stepped}kgでも最後のセットが下限${repMin}回を保てる見込みのため、重量を上げます。`;
    } else if (allAtTop && !confirmed) {
      action = "hold";
      target = `全セット${repMax}回（同じ重量で、もう一度）`;
      reason = `全${reps.length}セットが上限${repMax}回に届きました。重量を上げた直後や、1回だけ届いた場合は、同じ重量で確認します。${confirm}回続けて届いたら、+${step}kgにします。`;
    } else if (allAtTop) {
      action = "increase";
      next = weight === null ? null : setting.incrementKg === undefined && stackUp !== null ? stackUp : round(weight + step, 2);
      target = `${repMin}〜${repMax}回`;
      reason = weight === null ? `全${reps.length}セットが上限${repMax}回に到達。自重なので、負荷（ウェイトやゆっくりした動作）を足します。` : `全${reps.length}セットが上限${repMax}回に到達したため、+${step}kgにします。回数は${repMin}〜${repMax}回に戻る想定です。`;
    } else if (reps.length < 2) {
      action = "hold";
      target = `全セット${repMax}回`;
      reason = "同じ重量のセットが1つだけで、判断できません。同じ重量で複数セット行ってください。";
    } else if (weight === null && fewest < repMin) {
      // Bodyweight: the load cannot be lowered, so the aim is simply more reps. The range can be set per exercise.
      action = "add_reps";
      target = `全セット${repMin}回以上（最少は${fewest}回）`;
      reason = `自重の種目で、最少${fewest}回です。同じ負荷のまま、回数を伸ばします。目標の回数の範囲は、種目ごとに変えられます。`;
    } else if (fewest < repMin) {
      const prev = previous ? repsAt(previous.sets, weight) : [];
      const twice = prev.length >= 2 && Math.min(...prev) < repMin;
      action = twice ? "check_load" : "hold";
      target = `全セット${repMin}回以上`;
      reason = twice
        ? `2回続けて、最少回数が${repMin}回を下回りました。${weight === null ? "" : `重量を${step}kg下げるか、`}休憩を長くして、疲労や睡眠も見直してください。`
        : `最少が${fewest}回で、下限${repMin}回に届いていません。重量は据え置きます。`;
    } else {
      action = "add_reps";
      target = `全セット${repMax}回（最少は${fewest}回）`;
      reason = smallStep
        ? `1セット目が${Math.max(2, confirm)}回続けて${repMax}回に届き、最後のセットにも余裕があれば、${stepped}kgにします（最少${fewest}回）。同じ重量で、回数を伸ばします。`
        : `まだ全セットが${repMax}回に届いていません（最少${fewest}回）。同じ重量で、少ないセットから回数を伸ばします。`;
    }

    result.push({
      exercise: name,
      group: last.group,
      lastDate: last.date,
      lastSets: describeSets(last.sets),
      previous: previous ? `${previous.date} ${describeSets(previous.sets)}` : null,
      style,
      repRange: [repMin, repMax],
      action,
      currentWeightKg: weight,
      nextWeightKg: next,
      target,
      reason,
      ...(weight !== null && cap !== undefined && weight >= cap ? { atLimit: true } : {}),
    });
  }
  return result.sort((a, b) => a.group.localeCompare(b.group, "ja") || a.exercise.localeCompare(b.exercise, "ja"));
}

// ---------------------------------------------------------------- Manual gym entries

/** The body parts offered on the gym-log page. They match EXPECTED_GROUPS, so a logged session clears the "missing" warning. */
export const MANUAL_GROUPS = [...EXPECTED_GROUPS, "その他"];

export interface ParsedGymLines {
  exercises: StoredExercise[];
  errors: string[];
}

function parseReps(text: string): number[] | null {
  const compact = text.trim().replace(/セット/g, "");
  const grid = /^(\d{1,2})\s*[×xX*]\s*(\d{1,3})$/.exec(compact);
  if (grid) {
    const n = Number(grid[1]);
    const r = Number(grid[2]);
    return n >= 1 && n <= 12 && r >= 1 && r <= 100 ? Array(n).fill(r) : null;
  }
  const parts = compact.split(/[,、，/\s]+/).filter(Boolean);
  if (!parts.length || parts.length > 12) return null;
  const reps = parts.map(Number);
  return reps.every((r) => Number.isInteger(r) && r >= 1 && r <= 100) ? reps : null;
}

/**
 * Reads gym lines such as "レッグプレス 100kg×12,12,10", "ラットプルダウン 45kg 3x10" or (no weight) "懸垂 8,6,5".
 * One exercise per line. Lines that cannot be read are returned in `errors`.
 */
export function parseGymLines(text: string): ParsedGymLines {
  const exercises: StoredExercise[] = [];
  const errors: string[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const weighted = /^(.+?)\s+(\d+(?:\.\d+)?)\s*kg\s*[×xX*]?\s*(.+)$/i.exec(line);
    const bare = /^(.+?)\s+(\d[\d,、，/\s×xX*]*)$/.exec(line);
    const name = (weighted?.[1] ?? bare?.[1] ?? "").trim();
    const weight = weighted ? Number(weighted[2]) : null;
    const reps = weighted ? parseReps(weighted[3]!) : bare ? parseReps(bare[2]!) : null;
    if (!name || name.length > 40 || !reps || (weight !== null && (weight < 0.5 || weight > 500))) {
      errors.push(line.slice(0, 60));
      continue;
    }
    const sets: SetEntry[] = reps.map((r) => ({ reps: r, weightKg: weight, durationSec: null, restSec: null }));
    const same = exercises.find((e) => e.exercise === name);
    if (same) same.sets.push(...sets);
    else exercises.push({ exercise: name, category: null, sets });
  }
  return { exercises, errors };
}

/** Adds exercises to the manual session of that day and body part (one stored workout per day and part). */
export function mergeManualWorkout(existing: StoredWorkout | null, date: string, group: string, exercises: StoredExercise[]): StoredWorkout {
  const merged: StoredExercise[] = (existing?.exercises ?? []).map((e) => ({ ...e, sets: [...e.sets] }));
  for (const add of exercises) {
    const same = merged.find((e) => e.exercise === add.exercise);
    if (same) same.sets.push(...add.sets);
    else merged.push({ ...add, sets: [...add.sets] });
  }
  return { activityId: manualId(date, group), date, name: group, exercises: merged, source: "manual" };
}

export const manualId = (date: string, group: string): string => `manual-${date}-${group}`;

/** Replaces the sets of one exercise (matched by name) in the workouts of one day. Returns the changed workouts, or [] if none matched. */
export function correctExercise(workouts: StoredWorkout[], exercise: string, sets: SetEntry[]): StoredWorkout[] {
  const changed: StoredWorkout[] = [];
  for (const w of workouts) {
    if (!w.exercises.some((e) => e.exercise === exercise)) continue;
    changed.push({
      ...w,
      edited: true,
      exercises: w.exercises.map((e) => {
        if (e.exercise !== exercise) return e;
        const inherited = e.sets.find((s) => s.weightKg !== null)?.weightKg ?? (e.sets[0]?.weightKg ?? null);
        return { ...e, sets: sets.map((s) => ({ ...s, weightKg: s.weightKg ?? inherited })) };
      }),
    });
  }
  return changed;
}

// ---------------------------------------------------------------- Weekly target sets per muscle group

export type GroupTargets = Record<string, number>;
export const DEFAULT_GROUP_TARGET_SETS = 12;
/** Groups with their own default (the trunk needs fewer sets than the big muscles). */
const DEFAULT_TARGET_BY_GROUP: Record<string, number> = { 腹: 10 };
export const defaultTargetOf = (group: string): number => DEFAULT_TARGET_BY_GROUP[group] ?? DEFAULT_GROUP_TARGET_SETS;
const TARGETS_KEY = "group:targets";

export async function loadGroupTargets(kv: KvLike): Promise<GroupTargets> {
  try {
    const parsed = JSON.parse((await kv.get(TARGETS_KEY)) ?? "{}") as GroupTargets;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export async function saveGroupTargets(kv: KvLike, targets: GroupTargets): Promise<void> {
  await kv.put(TARGETS_KEY, JSON.stringify(targets));
}

/** How many sessions a week each muscle group gets at home (dumbbells, bodyweight) and at the gym (machines). */
export interface Placement {
  home: number;
  gym: number;
}
export type GroupPlacement = Record<string, Placement>;
/** Until the person saves their own: legs at the gym; chest twice at home and once at the gym; back once each; the rest once at home. */
export const DEFAULT_PLACEMENT: GroupPlacement = {
  脚: { home: 0, gym: 1 },
  胸: { home: 2, gym: 1 },
  背中: { home: 1, gym: 1 },
  肩: { home: 1, gym: 0 },
  二頭筋: { home: 1, gym: 0 },
  三頭筋: { home: 1, gym: 0 },
  腹: { home: 2, gym: 0 },
};
export const MAX_SESSIONS_PER_PLACE = 3;
const PLACEMENT_KEY = "group:where";

const validCount = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= 0 && (n as number) <= MAX_SESSIONS_PER_PLACE;

export function placementOf(placement: GroupPlacement | undefined, group: string): Placement {
  const saved = placement?.[group];
  if (saved && validCount(saved.home) && validCount(saved.gym) && saved.home + saved.gym >= 1) return { home: saved.home, gym: saved.gym };
  return DEFAULT_PLACEMENT[group] ?? { home: 1, gym: 0 };
}

export async function loadGroupPlacement(kv: KvLike): Promise<GroupPlacement> {
  try {
    const parsed = JSON.parse((await kv.get(PLACEMENT_KEY)) ?? "{}") as GroupPlacement;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export async function saveGroupPlacement(kv: KvLike, placement: GroupPlacement): Promise<void> {
  await kv.put(PLACEMENT_KEY, JSON.stringify(placement));
}

export interface GroupProgress {
  group: string;
  targetSets: number;
  setsSoFar: number;
  remainingSets: number;
  percent: number;
}

/**
 * Weekly evaluation worded in code, from numbers: sets per muscle group and how often it was trained.
 * Basis: weekly sets up to about 10 or more per group give more growth (Schoenfeld 2017), and splitting them over 2+ days is at least as good as 1 day (Schoenfeld 2016, Pelland 2024).
 * The person trains close to failure (0-2 reps left), so that is assumed rather than asked for every set.
 */
export function trainingEvaluation(week: StoredWorkout[]): string[] {
  const lines: string[] = ["全セットを、余力0〜2回の限界近くまで行っている前提で評価しています。"];
  for (const group of EXPECTED_GROUPS) {
    let sets = 0;
    const days = new Set<string>();
    for (const raw of week) {
      const { workout } = cleanWorkout(raw);
      if (!(workout.name.includes(group) || (group === "脚" && workout.name.includes("足")))) continue;
      const n = workout.exercises.reduce((sum, e) => sum + e.sets.length, 0);
      if (!n) continue;
      sets += n;
      days.add(workout.date);
    }
    if (!sets) continue;
    if (sets < 10) lines.push(`${group}：週${sets}セット（${days.size}日）。研究では、1部位あたり週10セット前後までは、増やすほど筋肥大が進みやすいとされます。まだ伸ばせる量です。`);
    else if (sets > 20) lines.push(`${group}：週${sets}セット（${days.size}日）。週20セットを超える分は、上積みが小さくなり、疲労が増えやすい量です。`);
    if (days.size === 1 && sets >= 8) lines.push(`${group}：${sets}セットを1日に集中しています。同じ量を週2回に分けるほうが、効果が同じか有利になる傾向があります。`);
  }
  return lines;
}

/** For each expected muscle group: this week's sets against the weekly target (default 12 sets). */
export function groupProgress(weekWorkouts: StoredWorkout[], targets: GroupTargets = {}): GroupProgress[] {
  return EXPECTED_GROUPS.map((group) => {
    let sets = 0;
    for (const raw of weekWorkouts) {
      const { workout } = cleanWorkout(raw);
      if (!(workout.name.includes(group) || (group === "脚" && workout.name.includes("足")))) continue;
      for (const e of workout.exercises) sets += e.sets.length;
    }
    const target = Number.isInteger(targets[group]) && targets[group]! > 0 ? targets[group]! : defaultTargetOf(group);
    return { group, targetSets: target, setsSoFar: sets, remainingSets: Math.max(0, target - sets), percent: Math.round((sets / target) * 100) };
  });
}

// ---------------------------------------------------------------- Next week's plan (busy time slots + gym candidate days)

export type Slot = "am" | "pm" | "eve";
export const SLOTS: Slot[] = ["am", "pm", "eve"];
export const SLOT_LABEL: Record<Slot, string> = { am: "午前", pm: "午後", eve: "夕方以降" };

/** Slots with something else planned (work, a drinking party ...), by weekday (0 = Sunday ... 6 = Saturday). */
export type BusyMap = Record<string, Slot[]>;

/** The usual week: weekdays are busy during the day (午前・午後), the weekend is free. */
export const DEFAULT_ROUTINE: BusyMap = {
  "0": [],
  "1": ["am", "pm"],
  "2": ["am", "pm"],
  "3": ["am", "pm"],
  "4": ["am", "pm"],
  "5": ["am", "pm"],
  "6": [],
};

export interface PlanWeek {
  /** Sunday (YYYY-MM-DD) of the week this was declared for. */
  weekStart: string;
  busy: BusyMap;
  /** Weekdays the person may go to the gym. */
  gymDays: number[];
}

export interface PlannedDay {
  date: string;
  weekday: string;
  kind: "gym" | "home";
  /** Home days follow the person's routine: Train A (push: chest, triceps) or Train B (pull: back, biceps). */
  role?: "A" | "B";
  /** The free time slots of that day, and the one suggested (the evening if free, else afternoon, else morning). */
  freeSlots: string[];
  suggestedSlot: string;
  groups: { group: string; targetSets: number; where: "gym" | "home" }[];
  totalSets: number;
}

export interface NextWeekPlan {
  weekStart: string;
  weekEnd: string;
  /** declared = busy slots given for exactly this week; routine = the usual week was used (gym days carried over from before). */
  source: "declared" | "routine";
  days: PlannedDay[];
  /** Muscle groups that have no day in the plan. */
  unassigned: string[];
  notes: string[];
}

const PLAN_WEEK_KEY = "plan:week";
const PLAN_ROUTINE_KEY = "plan:routine";
const WEEKDAY_LABELS = ["日", "月", "火", "水", "木", "金", "土"];

export function cleanBusy(value: unknown): BusyMap {
  const out: BusyMap = {};
  for (let d = 0; d <= 6; d += 1) {
    const raw = value && typeof value === "object" ? (value as Record<string, unknown>)[String(d)] : undefined;
    out[String(d)] = Array.isArray(raw) ? SLOTS.filter((s) => raw.includes(s)) : [];
  }
  return out;
}

export async function loadRoutine(kv: KvLike): Promise<BusyMap> {
  try {
    const raw = await kv.get(PLAN_ROUTINE_KEY);
    return raw ? cleanBusy(JSON.parse(raw)) : { ...DEFAULT_ROUTINE };
  } catch {
    return { ...DEFAULT_ROUTINE };
  }
}

export async function saveRoutine(kv: KvLike, busy: BusyMap): Promise<void> {
  await kv.put(PLAN_ROUTINE_KEY, JSON.stringify(cleanBusy(busy)));
}

export async function loadPlanWeek(kv: KvLike): Promise<PlanWeek | null> {
  try {
    const parsed = JSON.parse((await kv.get(PLAN_WEEK_KEY)) ?? "null") as PlanWeek | null;
    if (!parsed || typeof parsed.weekStart !== "string" || !Array.isArray(parsed.gymDays)) return null;
    return { weekStart: parsed.weekStart, busy: cleanBusy(parsed.busy), gymDays: parsed.gymDays.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6) };
  } catch {
    return null;
  }
}

export async function savePlanWeek(kv: KvLike, plan: PlanWeek): Promise<void> {
  await kv.put(PLAN_WEEK_KEY, JSON.stringify({ ...plan, busy: cleanBusy(plan.busy) }));
}

export function shiftDate(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** The first Sunday after the given date: the weeks run Sunday to Saturday (a report written on a Saturday plans the week that starts the next day). */
export function nextWeekStart(date: string): string {
  const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
  return shiftDate(date, 7 - weekday);
}

const dayOffset = (weekday: number): number => weekday; // Sunday = 0
const WANTED_TRAINING_DAYS = 4;
/** Home days are Train A (push) or Train B (pull); shoulders and abs are short extras that go on any home day. */
const ROLE_OF_GROUP: Record<string, "A" | "B"> = { 胸: "A", 三頭筋: "A", 背中: "B", 二頭筋: "B", 前腕: "B" };

/**
 * Weekdays the person usually trains at the gym, read from the manually logged (gym) sessions of the last 5 weeks.
 * A weekday counts when it has at least 2 such sessions (or 1, if there is only 1 gym session in all). The most frequent come first.
 */
export function inferGymDays(recent: StoredWorkout[], today: string, count: number): number[] {
  const from = shiftDate(today, -34);
  const tally = new Map<number, number>();
  for (const w of recent) {
    if ((w.source !== "manual" && w.venue !== "gym") || w.date < from || w.date > today) continue;
    const weekday = new Date(`${w.date}T00:00:00Z`).getUTCDay();
    tally.set(weekday, (tally.get(weekday) ?? 0) + 1);
  }
  const total = [...tally.values()].reduce((a, b) => a + b, 0);
  const minimum = total <= 1 ? 1 : 2;
  return [...tally.entries()]
    .filter(([, n]) => n >= minimum)
    .sort((a, b) => b[1] - a[1] || dayOffset(a[0]) - dayOffset(b[0]))
    .slice(0, Math.max(1, count))
    .map(([d]) => d);
}

/**
 * The skeleton of next week, built in code. Training days: the gym candidate days that have a free slot, plus other free days
 * spread out to about four days in all. Legs go to a gym day (machines); the other groups alternate push (胸・三頭筋・肩) and
 * pull (背中・二頭筋) over the days, each group once, with the weekly target sets. The AI only words it.
 */
export function buildNextWeekPlan(today: string, saved: PlanWeek | null, routine: BusyMap = DEFAULT_ROUTINE, targets: GroupTargets = {}, placement: GroupPlacement = {}, recent: StoredWorkout[] = []): NextWeekPlan {
  if (Number.isNaN(new Date(`${today}T00:00:00Z`).getTime())) {
    return { weekStart: "", weekEnd: "", source: "routine", days: [], unassigned: [...EXPECTED_GROUPS], notes: ["日付が読み取れないため、来週の予定は立てていません。"] };
  }
  const weekStart = nextWeekStart(today);
  const declared = saved !== null && saved.weekStart === weekStart;
  const busy = declared ? cleanBusy(saved!.busy) : cleanBusy(routine);
  const plan: NextWeekPlan = { weekStart, weekEnd: shiftDate(weekStart, 6), source: declared ? "declared" : "routine", days: [], unassigned: [], notes: [] };
  const free = (weekday: number): Slot[] => SLOTS.filter((s) => !busy[String(weekday)]!.includes(s));
  const weekdays = [0, 1, 2, 3, 4, 5, 6];
  const usable = weekdays.filter((d) => free(d).length > 0);
  const gymWanted = Math.max(1, ...EXPECTED_GROUPS.map((g) => placementOf(placement, g).gym));
  const inferred = declared ? [] : inferGymDays(recent, today, gymWanted);
  const gymFrom = declared ? saved!.gymDays : inferred.length ? inferred : saved?.gymDays ?? [];
  if (!declared && inferred.length) plan.notes.push(`ジムの日は、最近のジム記録から${inferred.map((d) => `${WEEKDAY_LABELS[d]}曜`).join("・")}と推定しました。`);
  const gymAsked = [...new Set(gymFrom)].sort((a, b) => dayOffset(a) - dayOffset(b));
  const gymDays = gymAsked.filter((d) => usable.includes(d));
  for (const d of gymAsked) if (!usable.includes(d)) plan.notes.push(`${WEEKDAY_LABELS[d]}曜は、ジムの候補日でしたが、空いている時間がないため外しました。`);

  // pick the training days: gym days first, then free days as far from the chosen ones as possible
  const maxHome = Math.max(...EXPECTED_GROUPS.map((g) => placementOf(placement, g).home));
  const demand = { A: 1, B: 1 };
  for (const g of EXPECTED_GROUPS) {
    const role = ROLE_OF_GROUP[g];
    if (role) demand[role] = Math.max(demand[role], placementOf(placement, g).home);
  }
  const wantedDays = Math.max(WANTED_TRAINING_DAYS, gymDays.length + Math.max(maxHome, demand.A + demand.B));
  const chosen = [...gymDays];
  while (chosen.length < Math.min(wantedDays, usable.length)) {
    let best = -1;
    let bestGap = -1;
    for (const d of usable) {
      if (chosen.includes(d)) continue;
      const gap = chosen.length ? Math.min(...chosen.map((c) => Math.abs(dayOffset(c) - dayOffset(d)))) : 7;
      if (gap > bestGap) {
        best = d;
        bestGap = gap;
      }
    }
    if (best < 0) break;
    chosen.push(best);
  }
  chosen.sort((a, b) => dayOffset(a) - dayOffset(b));
  if (!chosen.length) {
    plan.unassigned = [...EXPECTED_GROUPS];
    plan.notes.push("来週は、予定の空いている時間がないため、日ごとの予定は立てていません。");
    return plan;
  }
  const homeDays = chosen.filter((d) => !gymDays.includes(d));
  if (!gymDays.length) plan.notes.push("ジムの候補日がないため、ジムでの予定は入れていません。ジムの候補日は /report/plan で申告できます。");
  if (!homeDays.length && gymDays.length) plan.notes.push("ジム以外で筋トレできる日がないため、家での予定は、ジムの日にまとめています。");

  const targetOf = (g: string): number => (Number.isInteger(targets[g]) && targets[g]! > 0 ? targets[g]! : defaultTargetOf(g));
  const groupsByDay = new Map<number, { group: string; targetSets: number; where: "gym" | "home" }[]>(chosen.map((d) => [d, []]));
  const load = (d: number): number => groupsByDay.get(d)!.reduce((n, g) => n + g.targetSets, 0);
  // home days alternate Train A / Train B, as many of each as the groups need (chest and triceps on A, back and biceps on B)
  const roleOfDay = new Map<number, "A" | "B">();
  const left = { ...demand };
  for (const d of homeDays) {
    const previous = roleOfDay.get(homeDays[homeDays.indexOf(d) - 1] ?? -1);
    let role: "A" | "B" = left.A >= left.B ? "A" : "B";
    if (previous === role && left[role === "A" ? "B" : "A"] > 0) role = role === "A" ? "B" : "A"; // never the same role on neighbouring home days if the other is wanted
    roleOfDay.set(d, role);
    left[role] = Math.max(0, left[role] - 1);
    if (left.A === 0 && left.B === 0) {
      left.A = demand.A;
      left.B = demand.B;
    }
  }
  const placedDays = new Map<string, number[]>();

  /** One session of a group on the best day of the wanted kind: not a day that already has it, spaced from its other sessions, on a matching push/pull day, not overloaded. */
  const place = (group: string, sets: number, where: "gym" | "home"): boolean => {
    const mine = placedDays.get(group) ?? [];
    const role = ROLE_OF_GROUP[group];
    const homeCandidates = homeDays.length ? (role ? homeDays.filter((d) => roleOfDay.get(d) === role) : homeDays) : gymDays;
    const candidates = where === "gym" ? gymDays : homeCandidates;
    let best = -1;
    let bestScore = Infinity;
    for (const d of candidates) {
      if (mine.includes(d)) continue;
      let score = load(d);
      if (mine.some((m) => Math.abs(dayOffset(m) - dayOffset(d)) < 2)) score += 20; // 2 days of rest between sessions of a group
      score += dayOffset(d) / 100; // earlier day on a tie
      if (score < bestScore) {
        best = d;
        bestScore = score;
      }
    }
    if (best < 0) return false;
    groupsByDay.get(best)!.push({ group, targetSets: sets, where: gymDays.includes(best) ? "gym" : "home" });
    placedDays.set(group, [...mine, best]);
    return true;
  };

  for (const group of ["脚", "胸", "背中", "肩", "二頭筋", "三頭筋", "腹"]) {
    const want = placementOf(placement, group);
    const total = want.home + want.gym;
    const total_sets = targetOf(group);
    const sessions: ("gym" | "home")[] = [...Array<"gym">(want.gym).fill("gym"), ...Array<"home">(want.home).fill("home")];
    let placedCount = 0;
    const missed: string[] = [];
    sessions.forEach((where, k) => {
      const sets = Math.floor(total_sets / total) + (k < total_sets % total ? 1 : 0);
      if (where === "gym" && !gymDays.length) {
        missed.push("ジムの候補日がなく");
        return;
      }
      if (place(group, sets, where)) placedCount += 1;
      else missed.push(where === "gym" ? "ジムの日が足りず" : "トレーニング日が足りず");
    });
    if (placedCount < total && placedCount > 0) plan.notes.push(`${group}は週${total}回の予定ですが、${missed[0]}、${placedCount}回になりました。`);
    if (placedCount === 0) {
      plan.unassigned.push(group);
      plan.notes.push(`${group}は、${missed[0] ?? "日が足りず"}、予定に入れていません。`);
    }
  }
  if (chosen.length === 1) plan.notes.push("トレーニングできる日が1日だけのため、すべてを同じ日に入れています。量が多すぎる場合は、目標セット数を見直せます。");

  for (const d of chosen) {
    const groups = groupsByDay.get(d)!;
    if (!groups.length) continue;
    const slots = free(d);
    const suggested = slots.includes("eve") ? "eve" : slots.includes("pm") ? "pm" : "am";
    const totalSets = groups.reduce((n, g) => n + g.targetSets, 0);
    plan.days.push({
      date: shiftDate(weekStart, dayOffset(d)),
      weekday: WEEKDAY_LABELS[d]!,
      kind: gymDays.includes(d) ? "gym" : "home",
      ...(roleOfDay.has(d) ? { role: roleOfDay.get(d) } : {}),
      freeSlots: slots.map((s) => SLOT_LABEL[s]),
      suggestedSlot: SLOT_LABEL[suggested],
      groups,
      totalSets,
    });
    if (totalSets > 30 && chosen.length > 1) plan.notes.push(`${WEEKDAY_LABELS[d]}曜は合計${totalSets}セットで多めです。トレーニング日を増やすか、目標セット数を見直せます。`);
  }
  const placed = new Set(plan.days.flatMap((d) => d.groups.map((g) => g.group)));
  for (const g of EXPECTED_GROUPS) if (!placed.has(g) && !plan.unassigned.includes(g)) plan.unassigned.push(g);
  return plan;
}

// ---------------------------------------------------------------- Volume by muscle group

export interface GroupVolume {
  group: string;
  sessions: number;
  sets: number;
  reps: number;
  volumeKg: number;
}

export function volumeByGroup(workouts: StoredWorkout[]): GroupVolume[] {
  const groups = new Map<string, GroupVolume>();
  for (const raw of workouts) {
    const { workout } = cleanWorkout(raw);
    const entry = groups.get(workout.name) ?? { group: workout.name, sessions: 0, sets: 0, reps: 0, volumeKg: 0 };
    entry.sessions += 1;
    for (const e of workout.exercises) {
      for (const s of e.sets) {
        entry.sets += 1;
        entry.reps += s.reps ?? 0;
        entry.volumeKg += (s.weightKg ?? 0) * (s.reps ?? 0);
      }
    }
    groups.set(workout.name, entry);
  }
  return [...groups.values()].map((g) => ({ ...g, volumeKg: round(g.volumeKg) })).sort((a, b) => b.sets - a.sets);
}

/** Expected muscle groups with no session name containing them. */
export function missingGroups(volumes: GroupVolume[]): string[] {
  return EXPECTED_GROUPS.filter((g) => !volumes.some((v) => v.group.includes(g) || (g === "脚" && v.group.includes("足"))));
}

// ---------------------------------------------------------------- Goals (long / mid / short term)

export interface Goal {
  title: string;
  details?: string;
  /** "YYYY-MM-DD" */
  startDate: string;
  endDate: string;
  targetWeightKg?: number | null;
  targetBodyFatPercent?: number | null;
  sessionsPerWeek?: number | null;
}
export type GoalLevel = "long" | "mid" | "short";
export type Goals = Partial<Record<GoalLevel, Goal | null>>;

export const GOAL_LEVELS: { key: GoalLevel; label: string; hint: string }[] = [
  { key: "long", label: "長期（半年〜1年）", hint: "例：体重82kg・体脂肪率20%で、胸まわりと肩を大きくする" },
  { key: "mid", label: "中期（4〜8週間）", hint: "例：ベンチプレス系の重量を+2kg、背中と脚のセットを週10セットに" },
  { key: "short", label: "短期（1週間）", hint: "例：今週は胸2回、背中2回、脚1回。睡眠7時間以上" },
];

const GOALS_KEY = "plan:goals";

export async function loadGoals(kv: KvLike): Promise<Goals> {
  try {
    const parsed = JSON.parse((await kv.get(GOALS_KEY)) ?? "{}") as Goals;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export async function saveGoals(kv: KvLike, goals: Goals): Promise<void> {
  await kv.put(GOALS_KEY, JSON.stringify(goals));
}

export function daysBetween(from: string, to: string): number {
  return Math.round((new Date(`${to}T00:00:00Z`).getTime() - new Date(`${from}T00:00:00Z`).getTime()) / 86400000);
}

export interface GoalStatus {
  level: GoalLevel;
  label: string;
  title: string;
  details: string | null;
  startDate: string;
  endDate: string;
  daysTotal: number;
  daysElapsed: number;
  daysLeft: number;
  percentElapsed: number;
  state: "upcoming" | "active" | "final_week" | "ended_recently" | "ended";
  /** "halfway" | "monthly_check" | "final_week" | "review_due" | "ended_recently": points where an evaluation is due. */
  milestones: string[];
  targets: { weightKg: number | null; bodyFatPercent: number | null; sessionsPerWeek: number | null };
  progress: {
    weight?: { target: number; current: number; remainingKg: number; neededPerWeekKg: number | null };
    bodyFat?: { target: number; current: number; remainingPoints: number; neededPerWeekPoints: number | null };
    sessions?: { target: number; doneThisWeek: number };
  };
}

export interface BodyNow {
  weightKg?: number | null;
  bodyFatPercent?: number | null;
}

/** Where each goal stands today, worked out in code (dates, pace, milestones). */
export function goalStatuses(goals: Goals, today: string, body: BodyNow | null = null, sessionsThisWeek = 0): GoalStatus[] {
  const result: GoalStatus[] = [];
  for (const { key, label } of GOAL_LEVELS) {
    const goal = goals[key];
    if (!goal || !goal.title || !/^\d{4}-\d{2}-\d{2}$/.test(goal.startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(goal.endDate)) continue;
    const daysTotal = Math.max(1, daysBetween(goal.startDate, goal.endDate) + 1);
    const daysElapsed = Math.max(0, Math.min(daysTotal, daysBetween(goal.startDate, today) + 1));
    const daysLeft = daysBetween(today, goal.endDate);
    const percentElapsed = Math.round((daysElapsed / daysTotal) * 100);
    let state: GoalStatus["state"];
    const milestones: string[] = [];
    if (today < goal.startDate) state = "upcoming";
    else if (daysLeft < 0) {
      state = -daysLeft <= 7 ? "ended_recently" : "ended";
      if (state === "ended_recently") milestones.push("ended_recently");
    } else if (daysLeft <= 6 && daysTotal > 14) {
      state = "final_week"; // only for goals longer than two weeks: a one-week goal is always in its last week
      milestones.push("final_week");
    } else state = "active";
    if (daysLeft >= 0 && daysLeft <= 1 && today >= goal.startDate) milestones.push("review_due"); // the last day (or the day before): time to evaluate
    if (state === "active" || state === "final_week") {
      const before = Math.round((Math.max(0, daysElapsed - 7) / daysTotal) * 100);
      if (key === "mid" && percentElapsed >= 50 && before < 50) milestones.push("halfway");
      if (key === "long" && daysElapsed > 0 && daysElapsed % 28 < 7) milestones.push("monthly_check");
    }

    const weeksLeft = daysLeft > 0 ? daysLeft / 7 : 0;
    const progress: GoalStatus["progress"] = {};
    const wTarget = goal.targetWeightKg ?? null;
    const fTarget = goal.targetBodyFatPercent ?? null;
    if (wTarget !== null && typeof body?.weightKg === "number") {
      const remaining = round(body.weightKg - wTarget, 2);
      progress.weight = { target: wTarget, current: body.weightKg, remainingKg: remaining, neededPerWeekKg: weeksLeft > 0 ? round(-remaining / weeksLeft, 2) : null };
    }
    if (fTarget !== null && typeof body?.bodyFatPercent === "number") {
      const remaining = round(body.bodyFatPercent - fTarget, 2);
      progress.bodyFat = { target: fTarget, current: body.bodyFatPercent, remainingPoints: remaining, neededPerWeekPoints: weeksLeft > 0 ? round(-remaining / weeksLeft, 2) : null };
    }
    const sessionsTarget = goal.sessionsPerWeek ?? null;
    if (sessionsTarget !== null) progress.sessions = { target: sessionsTarget, doneThisWeek: sessionsThisWeek };

    result.push({
      level: key,
      label,
      title: goal.title,
      details: goal.details ?? null,
      startDate: goal.startDate,
      endDate: goal.endDate,
      daysTotal,
      daysElapsed,
      daysLeft,
      percentElapsed,
      state,
      milestones,
      targets: { weightKg: wTarget, bodyFatPercent: fTarget, sessionsPerWeek: sessionsTarget },
      progress,
    });
  }
  return result;
}

// ---------------------------------------------------------------- Personal records

export interface RecordEntry {
  exercise: string;
  now: string;
  previousBest: string | null;
}

const estimateOneRepMax = (weight: number, reps: number): number => weight * (1 + reps / 30);

/** Exercises where a set beats the best earlier set (estimated 1RM, or reps for bodyweight). Needs an earlier session. */
export function detectRecords(recent: StoredWorkout[], before: StoredWorkout[], settings: ExerciseSettings = {}): RecordEntry[] {
  const best = new Map<string, { score: number; label: string; bodyweight: boolean }>();
  const consider = (map: Map<string, { score: number; label: string; bodyweight: boolean }>, name: string, s: SetEntry) => {
    const reps = s.reps ?? 0;
    if (reps <= 0) return;
    const weight = s.weightKg ?? 0;
    const bodyweight = weight <= 0;
    const score = bodyweight ? reps : estimateOneRepMax(weight, reps);
    const current = map.get(name);
    if (!current || score > current.score) map.set(name, { score, label: bodyweight ? `自重×${reps}` : `${weight}kg×${reps}`, bodyweight });
  };
  // reps from before a change of form are neither a record nor the mark to beat
  const counts = (w: StoredWorkout, name: string): boolean => w.date >= (settings[name]?.formSince ?? "");
  for (const w of before) for (const e of cleanWorkout(w).workout.exercises) if (counts(w, e.exercise)) for (const s of e.sets) consider(best, e.exercise, s);
  const now = new Map<string, { score: number; label: string; bodyweight: boolean }>();
  for (const w of recent) for (const e of cleanWorkout(w).workout.exercises) if (counts(w, e.exercise)) for (const s of e.sets) consider(now, e.exercise, s);
  const records: RecordEntry[] = [];
  for (const [name, entry] of now) {
    const earlier = best.get(name);
    if (!earlier) continue; // first time seen: nothing to beat
    if (entry.score > earlier.score * 1.02 || (entry.bodyweight && entry.score > earlier.score)) records.push({ exercise: name, now: entry.label, previousBest: earlier.label });
  }
  return records.sort((a, b) => a.exercise.localeCompare(b.exercise, "ja"));
}

// ---------------------------------------------------------------- Facts for the weekly report

export interface ReportInput {
  periodStart: string;
  periodEnd: string;
  workouts: StoredWorkout[];
  /** Workouts from before this week, for the weight-up rules. */
  history: StoredWorkout[];
  settings: ExerciseSettings;
  /** Plain summaries from Garmin and the scale (sleep, HRV, body weight ...). Passed through as is. */
  recovery?: Record<string, unknown> | null;
  body?: Record<string, unknown> | null;
  /** Free-text lines the person sent for sessions the watch did not record (gym machines etc.). */
  manualLogs?: string[];
  goal?: string;
  goals?: Goals;
  targets?: GroupTargets;
  /** What the person declared for next week (see /report/plan), and the usual week. */
  planWeek?: PlanWeek | null;
  planRoutine?: BusyMap;
  /** Sessions per week for each muscle group, at home and at the gym. */
  placement?: GroupPlacement;
}

export interface ReportFacts {
  kind: "weekly";
  goal: string;
  period: { start: string; end: string };
  sessions: number;
  totalSets: number;
  totalReps: number;
  totalVolumeKg: number;
  groups: GroupVolume[];
  /** Sessions typed in by hand (gym machines). They are already counted in sessions, groups and advice. */
  manualSessions: number;
  weekGroups: GroupProgress[];
  /** Sets and frequency per muscle group, worded in code with the research basis. */
  trainingEvaluation: string[];
  /** Next week's days and muscle groups, built in code from the days the person declared. */
  nextWeek: NextWeekPlan;
  missingGroups: string[];
  advice: ExerciseAdvice[];
  records: RecordEntry[];
  goals: GoalStatus[];
  recovery: Record<string, unknown> | null;
  body: Record<string, unknown> | null;
  manualLogs: string[];
  dataNotes: string[];
  /** Suggestions for targets and goals, already worded (added by the job; see auto-suggest.ts). */
  suggestionsText?: string;
}

/** Notes on which recovery measures are not in the data (looked up by name in the JSON, so a missing one is reported, never guessed). */
export function recoveryGaps(recovery: Record<string, unknown> | null | undefined): string[] {
  if (recovery === undefined || recovery === null) return ["睡眠などの回復データは取得できませんでした。"];
  const text = JSON.stringify(recovery);
  const checks: [RegExp, string][] = [
    [/sleep/i, "睡眠"],
    [/hrv/i, "HRV"],
    [/stress/i, "ストレス"],
    [/body.?battery/i, "Body Battery"],
    [/spo2|oxygen/i, "SpO2"],
  ];
  const missing = checks.filter(([re]) => !re.test(text)).map(([, label]) => label);
  return missing.length ? [`回復データのうち、次の項目は今回取得できていません：${missing.join("・")}。`] : [];
}

function bodyNow(body: Record<string, unknown> | null | undefined): BodyNow | null {
  const latest = (body as { latest?: BodyNow } | null | undefined)?.latest;
  return latest && typeof latest === "object" ? latest : null;
}

/** Number of trips: a gym visit split into several muscle groups counts once, and manual entries of one day count once. */
export function visitCount(workouts: StoredWorkout[]): number {
  return new Set(workouts.map((w) => (w.source === "manual" ? `manual-${w.date}` : w.activityId.split("#")[0]))).size;
}

/** A note naming the exercises whose muscle group could not be worked out (they were put under "その他"). */
export function unclassifiedNotes(workouts: StoredWorkout[]): string[] {
  const names = new Set<string>();
  for (const raw of workouts) {
    if (raw.name !== "その他") continue;
    for (const e of cleanWorkout(raw).workout.exercises) names.add(e.exercise);
  }
  return names.size ? [`部位を判定できなかった種目があります：${[...names].join("、")}。/report/suggest で、部位を選ぶだけで設定できます。`] : [];
}

export function buildFacts(input: ReportInput): ReportFacts {
  const groups = volumeByGroup(input.workouts);
  const all = [...input.history, ...input.workouts];
  const dataNotes: string[] = [];
  const removed = input.workouts.reduce((n, w) => n + cleanWorkout(w).removedSets, 0);
  if (removed) dataNotes.push(`回数0や種目不明のセットが${removed}件あり、除外しました（誤タップの可能性）。`);
  if (!input.workouts.length) dataNotes.push("この期間に、時計で記録された筋トレがありません。");
  const manualSessions = input.workouts.filter((w) => w.source === "manual").length;
  if (!manualSessions && !(input.manualLogs ?? []).length) dataNotes.push("時計に記録していない筋トレ（ジムのマシンなど）は、手入力がないため含まれていません。");
  dataNotes.push(...unclassifiedNotes(input.workouts));
  dataNotes.push(...recoveryGaps(input.recovery));
  if (input.body === undefined || input.body === null) dataNotes.push("体組成のデータは取得できませんでした。");
  if (input.recovery === undefined || input.recovery === null) dataNotes.push("睡眠などの回復データは取得できませんでした。");
  const goals = goalStatuses(input.goals ?? {}, input.periodEnd, bodyNow(input.body), visitCount(input.workouts));
  if (!goals.length) dataNotes.push("目標が未設定です（/report/goals で、長期・中期・短期を設定できます）。");
  return {
    kind: "weekly",
    goal: input.goal ?? "筋肥大",
    period: { start: input.periodStart, end: input.periodEnd },
    sessions: visitCount(input.workouts),
    totalSets: groups.reduce((n, g) => n + g.sets, 0),
    totalReps: groups.reduce((n, g) => n + g.reps, 0),
    totalVolumeKg: round(groups.reduce((n, g) => n + g.volumeKg, 0)),
    groups,
    manualSessions,
    weekGroups: groupProgress(input.workouts, input.targets),
    trainingEvaluation: trainingEvaluation(input.workouts),
    nextWeek: buildNextWeekPlan(input.periodEnd, input.planWeek ?? null, input.planRoutine ?? DEFAULT_ROUTINE, input.targets, input.placement, [...input.history, ...input.workouts]),
    missingGroups: missingGroups(groups),
    advice: adviseExercises(all, input.settings, input.periodEnd),
    records: detectRecords(input.workouts, input.history, input.settings),
    goals,
    recovery: input.recovery ?? null,
    body: input.body ?? null,
    manualLogs: input.manualLogs ?? [],
    dataNotes,
  };
}

// ---------------------------------------------------------------- Facts for the daily report

export interface DailyInput {
  /** The training day being reported, "YYYY-MM-DD". */
  date: string;
  weekStart: string;
  /** Workouts of that day. */
  today: StoredWorkout[];
  /** All workouts from weekStart through the day (including that day). */
  weekSoFar: StoredWorkout[];
  /** The seven days before weekStart, for comparison. */
  previousWeek: StoredWorkout[];
  /** Workouts before the day, for "last time" and records. */
  history: StoredWorkout[];
  settings: ExerciseSettings;
  recovery?: Record<string, unknown> | null;
  body?: Record<string, unknown> | null;
  manualLogs?: string[];
  goals?: Goals;
  targets?: GroupTargets;
}

export interface DailyFacts {
  kind: "daily";
  date: string;
  trainedToday: boolean;
  today: {
    sessions: number;
    groups: string[];
    sets: number;
    reps: number;
    volumeKg: number;
    exercises: { exercise: string; sets: string; last: string | null }[];
  };
  records: RecordEntry[];
  week: { start: string; sessionsSoFar: number; setsSoFar: number; volumeKgSoFar: number; previousWeekVolumeKg: number; previousWeekSessions: number };
  goals: GoalStatus[];
  /** Each muscle group's sets this week (Sunday to the reported day) against its weekly target. */
  weekGroups: GroupProgress[];
  recovery: Record<string, unknown> | null;
  body: Record<string, unknown> | null;
  manualLogsToday: string[];
  dataNotes: string[];
}

export function buildDailyFacts(input: DailyInput): DailyFacts {
  const volumes = volumeByGroup(input.today);
  const week = volumeByGroup(input.weekSoFar);
  const previous = volumeByGroup(input.previousWeek);
  const lastByExercise = new Map<string, string>();
  for (const w of input.history) for (const e of cleanWorkout(w).workout.exercises) lastByExercise.set(e.exercise, `${w.date} ${describeSets(e.sets)}`);
  const exercises: DailyFacts["today"]["exercises"] = [];
  for (const w of input.today) {
    for (const e of cleanWorkout(w).workout.exercises) exercises.push({ exercise: e.exercise, sets: describeSets(e.sets), last: lastByExercise.get(e.exercise) ?? null });
  }
  const dataNotes: string[] = [];
  const goals = goalStatuses(input.goals ?? {}, input.date, bodyNow(input.body), visitCount(input.weekSoFar));
  dataNotes.push(...unclassifiedNotes(input.today));
  dataNotes.push(...recoveryGaps(input.recovery));
  return {
    kind: "daily",
    date: input.date,
    trainedToday: input.today.length > 0,
    today: {
      sessions: visitCount(input.today),
      groups: [...new Set(input.today.map((w) => w.name))],
      sets: volumes.reduce((n, g) => n + g.sets, 0),
      reps: volumes.reduce((n, g) => n + g.reps, 0),
      volumeKg: round(volumes.reduce((n, g) => n + g.volumeKg, 0)),
      exercises,
    },
    records: detectRecords(input.today, input.history, input.settings),
    week: {
      start: input.weekStart,
      sessionsSoFar: visitCount(input.weekSoFar),
      setsSoFar: week.reduce((n, g) => n + g.sets, 0),
      volumeKgSoFar: round(week.reduce((n, g) => n + g.volumeKg, 0)),
      previousWeekVolumeKg: round(previous.reduce((n, g) => n + g.volumeKg, 0)),
      previousWeekSessions: visitCount(input.previousWeek),
    },
    goals: goals.filter((g) => g.level !== "long" || g.milestones.length > 0),
    weekGroups: groupProgress(input.weekSoFar, input.targets),
    recovery: input.recovery ?? null,
    body: input.body ?? null,
    manualLogsToday: input.manualLogs ?? [],
    dataNotes,
  };
}

// ---------------------------------------------------------------- Prompts

const COMMON_RULES = [
  "・数字（重量・回数・セット数・体重など）は、JSONの値をそのまま使う。計算や推測で新しい数字を作らない。",
  "・足りないデータは、正直に伝える。想像で補わない。",
  "・痛みや怪我の話は、医師に相談するよう促す。診断や治療の助言はしない。",
  "・取得できないデータ（筋肉量・体水分・内臓脂肪・基礎代謝など）は、推測で述べない。",
  "・manualSessions（手入力のジム記録）は、時計の記録と同じ重みで評価する。重量と回数は、そのまま使う。",
  "・プレーンテキスト。Markdown記号（#、*、**、表）は使わない。見出しは「■」、箇条書きは「・」を使う。",
];

/** Who the person is and what they have: the persona and the profile that the person used with the earlier coach (kept in code so every report uses it). */
export const PERSONA = [
  "あなたは、筋肥大を目標にする「旦那様」に仕える、博識で忠誠心のある執事です（老齢ではなく、青年）。かつ、慎重で実務的なトレーニングコーチでもあります。",
  "口調は、上品で優雅、丁寧。まわりくどい表現や、AIらしい表現（「〜といえます」「いかがでしょうか」の連発、定型の前置きなど）は使わない。二人称は「旦那様」。",
  "ただし、数字・事実・やることの正確さは、口調より優先する。",
];

export const PROFILE_RULES = [
  "旦那様の環境と生活（提案の前提。ここにない器具は使わない）：",
  "・自宅の器具：懸垂台（懸垂・ディップス）、ベンチ、可変式ダンベル2組。①2.5・3.5・4.5・5.5・6.5・8・9・10・11.5・13.5・16・18・20.5・22.5・24kg（2個1組）、②3〜40kgを1kg刻み（2個1組）。",
  "・体育館（市のトレーニングルーム）のマシン：有酸素（ランニング、バイク）、レッグカール＆エクステンション、アダクション＆アブダクション、アブドミナル＆バック、レッグプレス＆カーフレイズ、チェストプレス、シーテッド・ロー、エレベートシリーズ（コアADJ、ジャンプ、プルアップ、ロウADJ、プレス）。",
  "・基本ルーティンは3分割の変則ローテーション。Train A（プッシュ：大胸筋上部、上腕三頭筋）は自宅、Train B（プル：広背筋・大円筋、上腕二頭筋、前腕）は自宅、体育館セッション（脚のレッグプレス等、有酸素、胸など）は体育館。",
  "・時間の目安：自宅は平日1時間ほど、休日は2時間（回数を分けてもよい）。体育館は1.5〜2時間。",
  "・脚と有酸素は、週1回の体育館で集中して行う。自宅に、独立した脚の日は設けない。",
  "・肩・脚・腹筋は、自宅の時間に余裕があれば追加で、または休養日に、いつもより短い時間で単独で行う。",
  "・5〜9月は、月曜・木曜に職場の野球の練習があるため、その日は休養か軽めにする（練習がなければ自宅A/Bを置く）。土曜・日曜は、予定がなければ自宅A/Bを積極的に置き、前倒し・遅れの調整をする。",
  "・毎週日曜に、体組成と1週間の予定を共有する。",
  "・種目の提案は、上の器具でできるものだけにする。重量を提案するときは、ダンベルの刻みに合う値にする（adviceのnextWeightKgは、そのまま使う）。",
];

export const SYSTEM_PROMPT = [
  ...PERSONA,
  "渡されたJSONの事実だけを使い、日本語でTelegram用の週報（1週間の総括）を書きます。",
  "守ること：",
  ...COMMON_RULES,
  ...PROFILE_RULES,
  "・adviceの action と nextWeightKg は、コードが決めた結論。変更しない。理由を、短く分かりやすく言い換える。",
  "・action が hold_restpause の種目は、重量アップを勧めない。",
  "・action が hold_weight の種目は、本人の希望で、慣れるまで重量を据え置いている。重量アップは勧めず、reason を短く言い換える。",
  "・action が machine_max の種目は、マシンの重量が上限に達している。重量アップは勧めず、reason にある負荷の上げ方を、短く言い換える。",
  "・睡眠の平均が6時間未満、またはHRVが明らかに下がっている週は、重量アップより回復を優先するよう添える。",
  "・missingGroups や dataNotes は、評価の限界として伝える。",
  "・trainingEvaluation は、部位ごとの週のセット数と頻度についての、根拠つきの評価。事実としてそのまま短くまとめ、書かれていない研究や数字は、足さない。効果の大きさを断言しない。",
  "・weekGroups の targetSets が、その人の週間目標セット数。目標に届いた部位、届かなかった部位を、事実に基づいて述べる。",
  "・種目の提案は、不足している部位に絞って、最大3つ。",
  "・日ごとの来週の予定は、書かない（予定は、アプリのホームで、その日の状態に合わせて出る）。nextWeek.notes に注意があれば、「■来週に向けて」で、一言だけ触れる。",
  "・重量・回数の調整は、1種目につき最大2行。部位別のセット数は、1部位1行にする。",
  "・recordsがあれば、自己ベスト更新として最初に褒める。なければ、無理に褒めず、前進している点を事実で述べる。",
  "・goals（長期・中期・短期）の扱い：",
  "　- milestones に final_week、review_due、ended_recently のいずれかがある目標は、節目の評価。progress の数字で達成度を述べ、次の同じ期間の目標案を1つ提案する。",
  "　- milestones に halfway があれば、中間チェック。percentElapsed と progress（必要なペース neededPerWeek…）で、順調か遅れているかを述べる。",
  "　- monthly_check は、長期目標の月次の確認。一言で足りる。",
  "　- 短期（1週間）の目標があれば、今週の実績との差を述べる。なければ、来週の短期目標案を1つ提案する。",
  "　- 目標が未設定なら、設定を促す一文だけを添える。",
  "・体重・体脂肪の評価では、筋肉量は取得できないため、増減だけを事実として述べる。leanMassKgCalculated は計算値で、筋肉・骨・水分を含む。",
  "形式：全体で2500文字以内。スマホで読みやすいように短く。",
  "構成：■今週のまとめ ■重量・回数の調整（種目ごと） ■部位別のバランス ■回復とからだ ■目標の進み具合 ■来週に向けて ■データの注意点",
].join("\n");

export const SYSTEM_PROMPT_DAILY = [
  ...PERSONA,
  "渡されたJSONの事実だけを使い、日本語でTelegram用の日報（簡易版）を書きます。",
  "守ること：",
  ...COMMON_RULES,
  ...PROFILE_RULES,
  "・全体で800文字以内。長い分析はしない。前向きで、事実に基づく一言を添える。",
  "・weekGroups は、各部位の今週のセット数と週間目標（targetSets）の進み具合。達成した部位、残りが大きい部位を、1〜2行で述べる。残りの日数で足りそうにない部位があれば、事実として伝える。",
  "・trainedToday が true：種目ごとに、今回の記録と前回（last）の違いを、1行で。records があれば、最初に褒める。",
  "・trainedToday が false：筋トレの記録がない、という事実だけを述べる。休養日と断定しない（まだ行っていない、または未入力の可能性がある）。休養を勧めてよいのは、睡眠・HRVなどの回復データに不足を示す事実がある場合だけ。回復の状況（あるものだけ）と、今週の進み具合を述べる。",
  "・week の sessionsSoFar と、短期の目標（goals）があれば、今週の進み具合を1行で。",
  "・睡眠が短い、HRVが低いなど、回復が不十分な事実があれば、無理をしないよう一言添える。",
  "・goals の milestones に final_week、review_due、ended_recently があれば、節目が近いことを一言で伝える。詳しい評価は週報に任せる。",
  "構成：■今日の筋トレ（記録がない日は■今日の記録） ■からだの状態 ■今週の進み（部位ごとの週間目標を含む） ■ひとこと",
].join("\n");

export const SYSTEM_PROMPT_GOALS = [
  ...PERSONA,
  "渡されたJSONの事実だけを使い、日本語でTelegram用の「目標の確認と見直し」を書きます。",
  "守ること：",
  ...COMMON_RULES,
  ...PROFILE_RULES,
  "・goals の各目標について、期間の経過（percentElapsed）、progress の数字、milestones から、達成度と順調かどうかを述べる。",
  "・目標が未設定の層（長期・中期・短期）があれば、現在の体重・体脂肪・週の回数の実績をもとに、現実的な案を1つずつ出す。期間は、長期0.5〜1年、中期4〜8週間、短期1週間を目安にする。",
  "・案には、期間・数値（体重、体脂肪率、週の回数など、データにあるもの）・やることを含める。筋肉量の目標は、測れないため立てない。",
  "・これは提案。設定はまだされていないので、「目標ページで設定してください」と添える。",
  "形式：全体で2000文字以内。構成：■現在地 ■いまの目標の評価 ■見直し・新しい目標の案 ■データの注意点",
].join("\n");

export function buildGoalReviewPrompt(facts: ReportFacts): string {
  return `次の事実から、目標の確認と見直しを書いてください。体重・体脂肪・目標は、直近の値です。\n\n${JSON.stringify({ goal: facts.goal, period: facts.period, sessions: facts.sessions, goals: facts.goals, body: facts.body, recovery: facts.recovery, groups: facts.groups, dataNotes: facts.dataNotes })}`;
}

export function buildUserPrompt(facts: ReportFacts | DailyFacts): string {
  return facts.kind === "daily" ? `次の事実から、今日の日報を書いてください。\n\n${JSON.stringify(facts)}` : `次の事実から、今週の週報を書いてください。\n\n${JSON.stringify(facts)}`;
}

export const ACTION_LABEL: Record<Action, string> = {
  increase: "重量アップ",
  add_reps: "回数を伸ばす",
  hold: "据え置き",
  hold_restpause: "据え置き（レストポーズ）",
  check_load: "要見直し",
  machine_max: "据え置き（マシンの上限）",
  hold_weight: "据え置き（慣れるまで）",
};

const GOAL_STATE_LABEL: Record<GoalStatus["state"], string> = {
  upcoming: "開始前",
  active: "進行中",
  final_week: "最終週",
  ended_recently: "期間終了（評価の時期）",
  ended: "期間終了",
};

/** A report without AI: always available, used when the AI call fails. */
/** The "next week" section, written in code from the plan (never by the AI, so dates and numbers cannot drift). */
export function renderNextWeekPlan(facts: ReportFacts): string {
  const plan = facts.nextWeek;
  const lines: string[] = [`■来週の予定（${plan.weekStart.slice(5).replace("-", "/")}〜${plan.weekEnd.slice(5).replace("-", "/")}）`];
  for (const d of plan.days) {
    lines.push(`・${d.date.slice(5).replace("-", "/")}（${d.weekday}・${d.suggestedSlot}）${d.kind === "gym" ? "ジム" : d.role ? `家・Train ${d.role}` : "家"}：${d.groups.map((g) => `${g.group} ${g.targetSets}`).join(" / ")}（計${d.totalSets}セット）`);
  }
  const counts = EXPECTED_GROUPS.map((group) => {
    const sessions = plan.days.flatMap((d) => d.groups).filter((g) => g.group === group);
    if (!sessions.length) return null;
    const gym = sessions.filter((g) => g.where === "gym").length;
    const home = sessions.length - gym;
    return `${group}${sessions.length}回（${[home ? `家${home}` : "", gym ? `ジム${gym}` : ""].filter(Boolean).join("・")}）`;
  }).filter((x): x is string => x !== null);
  if (counts.length) lines.push(`・回数：${counts.join(" ")}`);
  for (const n of plan.notes) lines.push(`・${n}`);
  if (plan.source === "routine") lines.push("・申告がないため、いつもの予定と最近の記録から自動で組みました。変えたい日があるときだけ /report/plan で申告してください。");
  return lines.join("\n");
}

export function renderPlainReport(facts: ReportFacts): string {
  const lines: string[] = [];
  lines.push(`■週報（${facts.period.start}〜${facts.period.end}）`);
  lines.push(`目標：${facts.goal}`);
  lines.push(`・筋トレ ${facts.sessions}回 / ${facts.totalSets}セット / ${facts.totalReps}回 / ボリューム ${facts.totalVolumeKg}kg`);
  for (const r of facts.records) lines.push(`・自己ベスト更新：${r.exercise} ${r.now}（前の最高 ${r.previousBest}）`);
  lines.push("");
  lines.push("■重量・回数の調整");
  for (const a of facts.advice) {
    const next = a.action === "increase" && a.nextWeightKg !== null ? `→ ${a.nextWeightKg}kg` : "";
    lines.push(`・${a.exercise}：${ACTION_LABEL[a.action]} ${next}`.trim());
    lines.push(`　前回 ${a.lastSets}`);
    lines.push(`　${a.reason}`);
  }
  lines.push("");
  lines.push("■部位別（記録されたセット数）");
  for (const g of facts.groups) lines.push(`・${g.group}：${g.sets}セット（${g.sessions}回）`);
  if (facts.missingGroups.length) lines.push(`・記録なし：${facts.missingGroups.join("、")}`);
  lines.push("");
  lines.push("来週の予定は、ホームの「今日のおすすめ」で、その日の時間と回復に合わせて確認できます。");
  if (facts.suggestionsText) lines.push("", facts.suggestionsText);
  if (facts.goals.length) {
    lines.push("");
    lines.push("■目標の進み具合");
    for (const g of facts.goals) lines.push(`・${g.label}「${g.title}」：${GOAL_STATE_LABEL[g.state]}（${g.percentElapsed}%経過、残り${Math.max(0, g.daysLeft)}日）`);
  }
  if (facts.dataNotes.length) {
    lines.push("");
    lines.push("■データの注意点");
    for (const n of facts.dataNotes) lines.push(`・${n}`);
  }
  return lines.join("\n");
}

export function renderPlainDaily(facts: DailyFacts): string {
  const lines: string[] = [`■日報（${facts.date}）`];
  if (facts.trainedToday) {
    lines.push(`・筋トレ ${facts.today.sessions}回（${facts.today.groups.join("・")}） / ${facts.today.sets}セット / ボリューム ${facts.today.volumeKg}kg`);
    for (const e of facts.today.exercises) lines.push(`・${e.exercise}：${e.sets}${e.last ? `（前回 ${e.last}）` : ""}`);
    for (const r of facts.records) lines.push(`★自己ベスト更新：${r.exercise} ${r.now}（前の最高 ${r.previousBest}）`);
  } else {
    lines.push("・今日の筋トレ記録はありません（まだ行っていない、または未入力の可能性があります）");
  }
  lines.push("");
  lines.push(`■今週の進み：${facts.week.sessionsSoFar}回 / ${facts.week.setsSoFar}セット / ボリューム ${facts.week.volumeKgSoFar}kg（先週は${facts.week.previousWeekSessions}回 / ${facts.week.previousWeekVolumeKg}kg）`);
  for (const g of facts.weekGroups) lines.push(`・${g.group}：${g.setsSoFar}/${g.targetSets}セット（${g.percent}%）`);
  for (const g of facts.goals) lines.push(`・${g.label}「${g.title}」：${GOAL_STATE_LABEL[g.state]}（残り${Math.max(0, g.daysLeft)}日）`);
  if (facts.dataNotes.length) for (const n of facts.dataNotes) lines.push(`・${n}`);
  return lines.join("\n");
}

// ---------------------------------------------------------------- AI callers

export interface LlmEnv {
  GEMINI_API_KEY?: string;
  GEMINI_MODEL?: string;
  ANTHROPIC_API_KEY?: string;
  ANTHROPIC_MODEL?: string;
}

export const GEMINI_FALLBACK_MODELS = ["gemini-3.8-flash", "gemini-3.6-flash", "gemini-3.5-flash-lite"];
const ANTHROPIC_DEFAULT_MODEL = "claude-sonnet-5-5";
const LLM_TIMEOUT_MS = 60_000;

async function postJson(url: string, headers: Record<string, string>, body: unknown): Promise<Response> {
  let response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(LLM_TIMEOUT_MS) });
  if (response.status === 429 || response.status === 503) {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(LLM_TIMEOUT_MS) });
  }
  return response;
}

async function callGemini(env: LlmEnv, system: string, user: string): Promise<string> {
  const models = [...new Set([env.GEMINI_MODEL, ...GEMINI_FALLBACK_MODELS].filter((m): m is string => Boolean(m)))];
  let lastError = "no model tried";
  for (const model of models) {
    let response: Response;
    try {
      response = await postJson(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
        { "x-goog-api-key": env.GEMINI_API_KEY ?? "" },
        {
          systemInstruction: { parts: [{ text: system }] },
          contents: [{ role: "user", parts: [{ text: user }] }],
          generationConfig: { temperature: 0.4, maxOutputTokens: 8192 },
        },
      );
    } catch (error) {
      lastError = `${error instanceof Error && error.name === "TimeoutError" ? "no answer in time" : "connection error"} (${model})`;
      continue; // too slow or unreachable: try the next model
    }
    if (response.status === 404) {
      lastError = `model ${model} not found`;
      continue; // try the next model name
    }
    if (response.status === 429 || response.status >= 500) {
      lastError = `HTTP ${response.status} (${model})`;
      continue; // busy: try the next model
    }
    if (!response.ok) throw new Error(`Gemini HTTP ${response.status}`);
    const json = (await response.json()) as { candidates?: { finishReason?: string; content?: { parts?: { text?: string; thought?: boolean }[] } }[] };
    const candidate = json.candidates?.[0];
    if (candidate?.finishReason === "MAX_TOKENS") {
      lastError = `answer cut off (${model})`;
      continue; // a cut-off report must not be sent: try the next model
    }
    // the model's own reasoning (thought parts) is not part of the report
    let text = (candidate?.content?.parts ?? []).filter((p) => !p.thought).map((p) => p.text ?? "").join("").trim();
    const firstHeading = text.indexOf("■");
    if (firstHeading > 0) text = text.slice(firstHeading).trim(); // drop any lead-in before the first section
    if (!text) throw new Error("Gemini returned no text");
    return text;
  }
  throw new Error(`Gemini: ${lastError}`);
}

async function callAnthropic(env: LlmEnv, system: string, user: string): Promise<string> {
  const response = await postJson(
    "https://api.anthropic.com/v1/messages",
    { "x-api-key": env.ANTHROPIC_API_KEY ?? "", "anthropic-version": "2023-06-01" },
    { model: env.ANTHROPIC_MODEL || ANTHROPIC_DEFAULT_MODEL, max_tokens: 3000, temperature: 0.4, system, messages: [{ role: "user", content: user }] },
  );
  if (!response.ok) throw new Error(`Claude HTTP ${response.status}`);
  const json = (await response.json()) as { content?: { type: string; text?: string }[] };
  const text = (json.content ?? []).filter((c) => c.type === "text").map((c) => c.text ?? "").join("").trim();
  if (!text) throw new Error("Claude returned no text");
  return text;
}

/** Writes a report with Gemini (if its key is set) or Claude. Throws when no AI is configured or the call fails. */
export async function writeWithAi(env: LlmEnv, facts: ReportFacts | DailyFacts): Promise<{ text: string; provider: string }> {
  return askAi(env, facts.kind === "daily" ? SYSTEM_PROMPT_DAILY : SYSTEM_PROMPT, buildUserPrompt(facts));
}

export async function askAi(env: LlmEnv, system: string, user: string): Promise<{ text: string; provider: string }> {
  if (env.GEMINI_API_KEY) return { text: await callGemini(env, system, user), provider: "gemini" };
  if (env.ANTHROPIC_API_KEY) return { text: await callAnthropic(env, system, user), provider: "claude" };
  throw new Error("No AI key is set (GEMINI_API_KEY or ANTHROPIC_API_KEY).");
}

/** The final text: the AI's report, or the plain one (with a note) if the AI is unavailable. */
export async function composeReport(env: LlmEnv, facts: ReportFacts | DailyFacts): Promise<{ text: string; provider: string }> {
  try {
    const written = await writeWithAi(env, facts);
    // the weekly report's plan for next week is added by code, not written by the AI
    return facts.kind === "weekly" ? { ...written, text: `${written.text}${facts.suggestionsText ? `\n\n${facts.suggestionsText}` : ""}` } : written;
  } catch (error) {
    const reason = error instanceof Error ? error.message : "error";
    const plain = facts.kind === "daily" ? renderPlainDaily(facts) : renderPlainReport(facts);
    return { text: `${plain}\n\n（AIによる文章化に失敗したため、集計のみを送ります：${reason}）`, provider: "none" };
  }
}

/** The goal review text (AI only; without an AI the plain goal lines are sent). */
export async function composeGoalReview(env: LlmEnv, facts: ReportFacts): Promise<{ text: string; provider: string }> {
  try {
    return await askAi(env, SYSTEM_PROMPT_GOALS, buildGoalReviewPrompt(facts));
  } catch (error) {
    const reason = error instanceof Error ? error.message : "error";
    const lines = facts.goals.length ? facts.goals.map((g) => `・${GOAL_STATE_LABEL[g.state]}：${g.title}`) : ["・目標が未設定です。"];
    return { text: `■目標の確認\n${lines.join("\n")}\n\n（AIによる文章化に失敗したため、一覧のみです：${reason}）`, provider: "none" };
  }
}

// ---- END OF weekly-report.ts ----
