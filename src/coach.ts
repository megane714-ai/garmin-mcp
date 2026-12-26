/**
 * The AI coach (a butler who is also a careful training coach): a short word for the day, answers to questions in the app,
 * and proposals the person can approve with one tap.
 *
 * The AI only writes words and proposals. Everything it may change is listed in PROPOSAL_KINDS and checked in code
 * (the exercise must exist, numbers must be in range); nothing is changed until the person taps 承認.
 */

import { savePhase, PHASE_LABEL, type Phase } from "./goal-plan";
import { askAi, daysBetween, loadGoals, saveGoals, EXPECTED_GROUPS, loadExerciseSettings, PERSONA, PROFILE_RULES, saveExerciseSettings, loadGroupTargets, saveGroupTargets, shiftDate, type ExerciseSetting, type KvLike, type LlmEnv } from "./weekly-report";

// ---------------------------------------------------------------- Weather

export interface Place {
  name: string;
  latitude: number;
  longitude: number;
}
export interface Weather {
  place: string;
  maxC: number;
  minC: number;
  rainPercent: number | null;
  label: string;
}

const PLACE_KEY = "coach:place";
export const DEFAULT_PLACE: Place = { name: "東京", latitude: 35.6812, longitude: 139.7671 };

export async function loadPlace(kv: KvLike): Promise<Place> {
  try {
    const p = JSON.parse((await kv.get(PLACE_KEY)) ?? "null") as Place | null;
    return p && typeof p.latitude === "number" && typeof p.longitude === "number" && p.name ? p : DEFAULT_PLACE;
  } catch {
    return DEFAULT_PLACE;
  }
}

/** Looks a place up by name (Open-Meteo's free geocoding) and keeps it. Returns the place, or null when nothing was found. */
export async function setPlaceByName(kv: KvLike, name: string, fetchImpl: typeof fetch = (i, o) => fetch(i, o)): Promise<Place | null> {
  const query = name.trim().slice(0, 40);
  if (!query) return null;
  try {
    const response = await fetchImpl(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(query)}&count=1&language=ja&format=json`, { signal: AbortSignal.timeout(8000) });
    if (!response.ok) return null;
    const json = (await response.json()) as { results?: { name?: string; latitude?: number; longitude?: number; admin1?: string }[] };
    const hit = json.results?.[0];
    if (!hit || typeof hit.latitude !== "number" || typeof hit.longitude !== "number") return null;
    const place: Place = { name: hit.name ?? query, latitude: hit.latitude, longitude: hit.longitude };
    await kv.put(PLACE_KEY, JSON.stringify(place));
    return place;
  } catch {
    return null;
  }
}

const WEATHER_LABELS: [number, string][] = [
  [0, "快晴"], [1, "晴れ"], [2, "晴れ時々くもり"], [3, "くもり"], [45, "霧"], [48, "霧"], [51, "小雨"], [53, "小雨"], [55, "雨"], [61, "雨"], [63, "雨"], [65, "強い雨"], [71, "雪"], [73, "雪"], [75, "大雪"], [80, "にわか雨"], [81, "にわか雨"], [82, "強いにわか雨"], [95, "雷雨"],
];
const weatherLabel = (code: number): string => WEATHER_LABELS.find(([c]) => c === code)?.[1] ?? "くもり";

export async function fetchWeather(place: Place, fetchImpl: typeof fetch = (i, o) => fetch(i, o)): Promise<Weather | null> {
  try {
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${place.latitude}&longitude=${place.longitude}&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max&timezone=Asia%2FTokyo&forecast_days=1`;
    const response = await fetchImpl(url, { signal: AbortSignal.timeout(8000) });
    if (!response.ok) return null;
    const d = ((await response.json()) as { daily?: Record<string, number[]> }).daily;
    if (!d || typeof d.temperature_2m_max?.[0] !== "number") return null;
    return { place: place.name, maxC: Math.round(d.temperature_2m_max![0]!), minC: Math.round(d.temperature_2m_min?.[0] ?? d.temperature_2m_max![0]!), rainPercent: d.precipitation_probability_max?.[0] ?? null, label: weatherLabel(d.weather_code?.[0] ?? 3) };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- Context (built by the app screen from its own data)

export interface CoachContext {
  date: string;
  weekday: string;
  condition: Record<string, unknown> | null;
  recovery: { group: string; percent: number; state: string; daysSince: number | null }[];
  todayPick: { minutes: number; note: string; plans: { plan: string; minutes: number; groups: string[]; readiness: number; remainingSets: number }[] };
  gym: { yesterday: boolean; tomorrow: boolean };
  week: { group: string; done: number; target: number }[];
  advice: { exercise: string; action: string; currentWeightKg: number | null; nextWeightKg: number | null; repRange: [number, number]; lastSets: string }[];
  planUpdates: string[];
  body: Record<string, unknown> | null;
  goals: string[];
  phase?: string | null;
  goalReview?: { verdict: string; lines: string[]; alternative: { weightKg: number; bodyFatPercent: number } | null; endDateForSameTargets: string | null } | null;
  weather: Weather | null;
}

// ---------------------------------------------------------------- Proposals

export type ProposalKind = "hold_weight" | "rep_range" | "machine_max" | "target_sets" | "style" | "phase" | "long_goal" | "mid_goal";

export interface Proposal {
  id: string;
  kind: ProposalKind;
  exercise?: string;
  group?: string;
  days?: number;
  min?: number;
  max?: number;
  kg?: number;
  sets?: number;
  style?: "straight" | "restpause";
  phase?: Phase;
  bodyFat?: number;
  endDate?: string;
  title?: string;
  details?: string;
  sessions?: number;
  /** The AI's reason, shown with the buttons. */
  reason: string;
  status: "pending" | "applied" | "dismissed";
  createdAt: string;
}

const PROPOSALS_KEY = "coach:proposals";

/** Withdraws open proposals of the given kinds made by the code (their reasons may be out of date). */
export async function dismissPending(kv: KvLike, kinds: ProposalKind[], onlyCodeMade = true): Promise<void> {
  const all = await loadProposals(kv);
  let changed = false;
  for (const p of all) if (p.status === "pending" && kinds.includes(p.kind) && (!onlyCodeMade || p.id.includes("g"))) { p.status = "dismissed"; changed = true; }
  if (changed) await saveProposals(kv, all);
}

/** Adds proposals made by the code itself (the goal review), not by the AI. */
export async function addProposals(kv: KvLike, list: Proposal[]): Promise<void> {
  const all = await loadProposals(kv);
  const open = new Set(all.filter((p) => p.status === "pending").map((p) => `${p.kind}:${p.phase ?? ""}${p.kg ?? ""}${p.bodyFat ?? ""}${p.endDate ?? ""}`));
  const fresh = list.filter((p) => !open.has(`${p.kind}:${p.phase ?? ""}${p.kg ?? ""}${p.bodyFat ?? ""}${p.endDate ?? ""}`));
  if (fresh.length) await saveProposals(kv, [...all, ...fresh]);
}

export async function loadProposals(kv: KvLike): Promise<Proposal[]> {
  try {
    const parsed = JSON.parse((await kv.get(PROPOSALS_KEY)) ?? "[]") as Proposal[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}
async function saveProposals(kv: KvLike, list: Proposal[]): Promise<void> {
  await kv.put(PROPOSALS_KEY, JSON.stringify(list.slice(-40)), { expirationTtl: 180 * 86400 });
}

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** Checks one proposal written by the AI. Returns null for anything that is not allowed or makes no sense. */
export function normalizeProposal(raw: unknown, knownExercises: string[], now: Date, index = 0): Proposal | null {
  const r = (raw ?? {}) as Record<string, unknown>;
  const kind = String(r.kind ?? "") as ProposalKind;
  const reason = String(r.reason ?? "").trim().slice(0, 200);
  if (!reason) return null;
  const base = { id: `${now.getTime().toString(36)}${index}`, kind, reason, status: "pending" as const, createdAt: now.toISOString() };
  const exercise = String(r.exercise ?? "");
  const knows = knownExercises.includes(exercise);
  if (kind === "hold_weight") {
    const days = Math.round(Number(r.days));
    return knows && days >= 7 && days <= 56 ? { ...base, exercise, days } : null;
  }
  if (kind === "rep_range") {
    const min = Math.round(Number(r.min));
    const max = Math.round(Number(r.max));
    return knows && min >= 3 && max <= 40 && min < max ? { ...base, exercise, min, max } : null;
  }
  if (kind === "machine_max") {
    const kg = Number(r.kg);
    return knows && isNum(kg) && kg > 0 && kg <= 400 ? { ...base, exercise, kg } : null;
  }
  if (kind === "style") {
    const style = r.style === "restpause" ? "restpause" : r.style === "straight" ? "straight" : null;
    return knows && style ? { ...base, exercise, style } : null;
  }
  if (kind === "target_sets") {
    const group = String(r.group ?? "");
    const sets = Math.round(Number(r.sets));
    return EXPECTED_GROUPS.includes(group) && sets >= 4 && sets <= 30 ? { ...base, group, sets } : null;
  }
  const today = now.toISOString().slice(0, 10);
  const endDate = String(r.endDate ?? "");
  const endOk = /^\d{4}-\d{2}-\d{2}$/.test(endDate) ? daysBetween(today, endDate) : -1;
  if (kind === "phase") {
    const phase = String(r.phase ?? "") as Phase;
    return phase in PHASE_LABEL ? { ...base, phase } : null;
  }
  if (kind === "long_goal") {
    const kg = Number(r.kg);
    const bodyFat = Number(r.bodyFat);
    return isNum(kg) && kg >= 40 && kg <= 130 && isNum(bodyFat) && bodyFat >= 5 && bodyFat <= 35 && endOk >= 28 && endOk <= 450 ? { ...base, kg, bodyFat, endDate } : null;
  }
  if (kind === "mid_goal") {
    const title = String(r.title ?? "").trim().slice(0, 60);
    const sessions = r.sessions === undefined || r.sessions === null ? undefined : Math.round(Number(r.sessions));
    const details = String(r.details ?? "").trim().slice(0, 300);
    if (!title || endOk < 21 || endOk > 150 || (sessions !== undefined && !(sessions >= 1 && sessions <= 7))) return null;
    return { ...base, title, endDate, details: details || undefined, sessions };
  }
  return null;
}

export function describeProposal(p: Proposal): string {
  switch (p.kind) {
    case "hold_weight": return `「${p.exercise}」の重量を、${p.days}日間、据え置く`;
    case "rep_range": return `「${p.exercise}」の回数の範囲を、${p.min}〜${p.max}回にする`;
    case "machine_max": return `「${p.exercise}」の重量の上限を、${p.kg}kgにする`;
    case "style": return `「${p.exercise}」を、${p.style === "restpause" ? "レストポーズ" : "ストレートセット"}として扱う`;
    case "target_sets": return `「${p.group}」の週の目標を、${p.sets}セットにする`;
    case "phase": return `いまの時期を「${PHASE_LABEL[p.phase!]}」にする`;
    case "long_goal": return `長期目標を、体重${p.kg}kg・体脂肪率${p.bodyFat}%（${p.endDate}まで）にする`;
    case "mid_goal": return `中期目標を、「${p.title}」（${p.endDate}まで${p.sessions ? `・週${p.sessions}回` : ""}）にする`;
  }
}

/** Approves or dismisses a proposal. Returns the text to show, or null when the proposal is not found or already decided. */
export async function decideProposal(kv: KvLike, id: string, approve: boolean, today: string): Promise<string | null> {
  const list = await loadProposals(kv);
  const p = list.find((x) => x.id === id);
  if (!p || p.status !== "pending") return null;
  if (!approve) {
    p.status = "dismissed";
    await saveProposals(kv, list);
    return "見送りました。";
  }
  if (p.kind === "phase") {
    await savePhase(kv, { phase: p.phase!, since: today, reason: p.reason });
  } else if (p.kind === "long_goal") {
    const goals = await loadGoals(kv);
    await saveGoals(kv, { ...goals, long: { title: `体重${p.kg}kg・体脂肪率${p.bodyFat}%`, details: p.reason, startDate: today, endDate: p.endDate!, targetWeightKg: p.kg, targetBodyFatPercent: p.bodyFat } });
  } else if (p.kind === "mid_goal") {
    const goals = await loadGoals(kv);
    await saveGoals(kv, { ...goals, mid: { title: p.title!, details: p.details ? `${p.details}` : p.reason, startDate: today, endDate: p.endDate!, sessionsPerWeek: p.sessions ?? null } });
  } else if (p.kind === "target_sets") {
    const targets = await loadGroupTargets(kv);
    await saveGroupTargets(kv, { ...targets, [p.group!]: p.sets! });
  } else {
    const settings = await loadExerciseSettings(kv);
    const current: ExerciseSetting = { ...(settings[p.exercise!] ?? {}) };
    if (p.kind === "hold_weight") current.holdUntil = shiftDate(today, p.days!);
    else if (p.kind === "rep_range") {
      current.repMin = p.min;
      current.repMax = p.max;
    } else if (p.kind === "machine_max") current.maxWeightKg = p.kg;
    else if (p.kind === "style") {
      current.style = p.style;
    }
    await saveExerciseSettings(kv, { ...settings, [p.exercise!]: current });
  }
  p.status = "applied";
  await saveProposals(kv, list);
  return `反映しました：${describeProposal(p)}`;
}

// ---------------------------------------------------------------- Word of the day

const briefKey = (date: string): string => `coach:brief:${date}`;

export async function loadBrief(kv: KvLike, date: string): Promise<string | null> {
  return (await kv.get(briefKey(date))) || null;
}

/** What the body data looked like when a word was written; if it has changed since, the word is out of date. */
export const conditionStamp = (c: { date?: unknown; sleepScore?: unknown; bodyBatteryWake?: unknown; hrv?: unknown } | null): string =>
  c ? [c.date, c.sleepScore, c.bodyBatteryWake, c.hrv].map((v) => (v === null || v === undefined ? "-" : String(v))).join("|") : "none";

const stampKey = (date: string): string => `coach:brief-cond:${date}`;

/** True when today's word was written from other body data than what the app shows now (it is written again). */
export async function briefIsStale(kv: KvLike, date: string, current: { date?: unknown; sleepScore?: unknown; bodyBatteryWake?: unknown; hrv?: unknown } | null, plan = ""): Promise<boolean> {
  if (!(await loadBrief(kv, date))) return false;
  const stamp = await kv.get(stampKey(date));
  return stamp !== `${conditionStamp(current)}#${plan}`;
}

const RULES = [
  "渡されたJSONの事実だけを使います。JSONにない数値・種目・日付は作らない。分からないことは、分からないと言う。",
  "conditionのdateが、今日の日付（date）と違うときは、まだ今日の睡眠データが届いていません。「昨日のデータでは」と断り、今日の体の状態として断定しない。",
  "回復度（percent）は推定値です。断定せず、「目安」として扱う。",
  "睡眠・Body Battery・HRVが悪いときは、無理をさせず、重量や時間を控える案を出す。気温が低い日は、ウォームアップを念入りに、という程度の助言はよいが、医療的な助言はしない。",
  "ジムの前後（gym.yesterday / gym.tomorrow）は、胸・背中・脚を避け、休養か肩・腕・腹を短めにする。",
  "筋肥大の助言は、次の範囲にとどめる：十分な重量でのセットを限界の0〜2回手前まで、週に1部位あたり10セット前後以上、週2回以上の頻度、5〜30回でも筋肥大は似る。",
];

export function briefPrompts(ctx: CoachContext): { system: string; user: string } {
  return {
    system: [
      ...PERSONA,
      "旦那様への「今日の一言」を、日本語で、2〜3文（150字以内）で書きます。",
      "内容は、①今日の体の状態（睡眠・Body Battery・HRV・回復の目安のうち、重要なものを1つか2つ）、②今日の方針（やる／軽くする／休む）。ワークアウトの名前は書かない（今日のおすすめは、画面に別に、時間ごとに表示される）、③天気や気温を踏まえた一言、の順です。",
      "守ること：",
      "todayPickは、方針を決めるための参考です。ワークアウト名や部位名（腹筋、三頭筋など）は、文章に書かない。「予定通り」「予定どおり」とも書かない。",
      ...RULES,
      "見出し・箇条書き・記号の装飾は使わず、文章だけを返す。",
      ...PROFILE_RULES,
    ].join("\n"),
    user: JSON.stringify(ctx),
  };
}

/** Writes today's word with the AI and keeps it. Returns the text (null when the AI is not available). */
export async function generateBrief(env: LlmEnv, kv: KvLike, ctx: CoachContext, call: typeof askAi = askAi, plan = ""): Promise<string | null> {
  try {
    const { system, user } = briefPrompts(ctx);
    const { text } = await call(env, system, user);
    const clean = text.replace(/\s+/g, " ").trim().slice(0, 400);
    if (!clean) {
      await saveBriefError(kv, ctx.date, "AIの答えが空でした");
      return null;
    }
    await kv.put(briefKey(ctx.date), clean, { expirationTtl: 3 * 86400 });
    await saveBriefError(kv, ctx.date, "");
    await kv.put(stampKey(ctx.date), `${conditionStamp(ctx.condition as { date?: unknown } | null)}#${plan}`, { expirationTtl: 3 * 86400 });
    return clean;
  } catch (error) {
    // the reason is shown on the card (HTTP status, model name: never a key or health data)
    await saveBriefError(kv, ctx.date, error instanceof Error ? error.message : "error");
    return null;
  }
}

const errorKey = (date: string): string => `coach:brief-err:${date}`;

async function saveBriefError(kv: KvLike, date: string, reason: string): Promise<void> {
  try {
    await kv.put(errorKey(date), reason.replace(/\s+/g, " ").slice(0, 80), { expirationTtl: 86400 });
  } catch {
    // only a note
  }
}

/** Why the last try to write today's word failed (empty when the last try worked or none failed). */
export async function loadBriefError(kv: KvLike, date: string): Promise<string | null> {
  return (await kv.get(errorKey(date))) || null;
}

// ---- writing the word again: how often

export const REDO_MAX_WRITTEN = 3;
export const REDO_MAX_FAILED = 8;
export const REDO_GAP_MS = 30 * 60 * 1000;

function parseRedo(raw: string | null): { written: number; last: number; failed: number } {
  const [written = 0, last = 0, failed = 0] = (raw ?? "").split("|").map((x) => Number(x) || 0);
  return { written, last, failed };
}

/** Whether the word may be written again now: at most 3 written ones a day, and a failed try does not use one up (at most 8 failed tries), 30 minutes apart. */
export function redoAllowed(raw: string | null, nowMs: number): boolean {
  const r = parseRedo(raw);
  return r.written < REDO_MAX_WRITTEN && r.failed < REDO_MAX_FAILED && nowMs - r.last > REDO_GAP_MS;
}

/** The new record: with ok undefined the try is only started (the time is set so that it is not repeated within 30 minutes), then true/false for its end. */
export function redoRecord(raw: string | null, nowMs: number, ok?: boolean): string {
  const r = parseRedo(raw);
  return `${r.written + (ok === true ? 1 : 0)}|${nowMs}|${r.failed + (ok === false ? 1 : 0)}`;
}

// ---------------------------------------------------------------- Chat

export interface ChatTurn {
  role: "user" | "coach";
  text: string;
  at: string;
}
const CHAT_KEY = "coach:chat";

export async function loadChat(kv: KvLike): Promise<ChatTurn[]> {
  try {
    const parsed = JSON.parse((await kv.get(CHAT_KEY)) ?? "[]") as ChatTurn[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function chatPrompts(ctx: CoachContext, history: ChatTurn[], question: string): { system: string; user: string } {
  return {
    system: [
      ...PERSONA,
      "旦那様からの質問に、日本語で答えます。トレーニングの記録・体の状態・計画について、データに基づいて、具体的に答える。",
      "返すのは、次の形のJSONだけです（前後に文章やコードブロックを付けない）：",
      '{"reply":"旦那様への答え（300字以内、見出し・箇条書きなし）","proposals":[{"kind":"hold_weight|rep_range|machine_max|target_sets|style","exercise":"種目名（JSONのadviceにある名前そのまま）","group":"部位（target_setsのみ）","days":7〜56,"min":回数,"max":回数,"kg":重量,"sets":セット数,"style":"straight|restpause","phase":"cut|recomp|build|maintain","bodyFat":体脂肪率,"endDate":"YYYY-MM-DD","title":"中期目標の題（40字以内）","details":"中期目標の中身（指標を含む、200字以内）","sessions":週の回数,"reason":"理由（60字以内）"}]}',
      "proposalsは、設定を変えると良いと判断したときだけ、最大2件。使うキーは種類ごとに必要なものだけ（hold_weight: exercise, days／rep_range: exercise, min, max／machine_max: exercise, kg／target_sets: group, sets／style: exercise, style／phase: phase（時期の切り替え。cut=減量期,recomp=両立期,build=増量期,maintain=維持期）／long_goal: kg, bodyFat, endDate／mid_goal: title, details, endDate（8〜12週間先）, sessions）。目標の数値は、渡されたgoalReviewの数値の範囲に収める。変更する必要がなければ、空の配列にする。",
      "提案は、旦那様が承認ボタンを押すまで反映されない。反映済みのように書かない。",
      "守ること：",
      ...RULES,
      ...PROFILE_RULES,
    ].join("\n"),
    user: JSON.stringify({ facts: ctx, conversation: history.slice(-8).map((t) => ({ role: t.role, text: t.text })), question }),
  };
}

/** The AI's answer as {reply, proposals}. Tolerates code fences and a lead-in. */
export function parseChatAnswer(text: string): { reply: string; proposals: unknown[] } {
  const stripped = text.replace(/```(?:json)?/gi, "").trim();
  const start = stripped.indexOf("{");
  const end = stripped.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      const j = JSON.parse(stripped.slice(start, end + 1)) as { reply?: unknown; proposals?: unknown };
      if (typeof j.reply === "string" && j.reply.trim()) return { reply: j.reply.trim().slice(0, 800), proposals: Array.isArray(j.proposals) ? j.proposals : [] };
    } catch {
      // fall through: the whole text is the reply
    }
  }
  return { reply: stripped.slice(0, 800), proposals: [] };
}

/** Asks the coach; keeps the question, the answer and any valid proposals. */
export async function askCoach(env: LlmEnv, kv: KvLike, now: Date, ctx: CoachContext, question: string, call: typeof askAi = askAi): Promise<{ ok: true; reply: string; proposals: Proposal[] } | { ok: false; error: string }> {
  const q = question.trim().slice(0, 500);
  if (!q) return { ok: false, error: "質問が空です" };
  const history = await loadChat(kv);
  try {
    const { system, user } = chatPrompts(ctx, history, q);
    const { text } = await call(env, system, user);
    const answer = parseChatAnswer(text);
    const known = ctx.advice.map((a) => a.exercise);
    const proposals = answer.proposals.slice(0, 2).map((p, i) => normalizeProposal(p, known, now, i)).filter((p): p is Proposal => p !== null);
    const at = now.toISOString();
    await kv.put(CHAT_KEY, JSON.stringify([...history, { role: "user", text: q, at }, { role: "coach", text: answer.reply, at }].slice(-24)), { expirationTtl: 90 * 86400 });
    if (proposals.length) await saveProposals(kv, [...(await loadProposals(kv)), ...proposals]);
    return { ok: true, reply: answer.reply, proposals };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "error" };
  }
}
// ---- END OF coach.ts ----
