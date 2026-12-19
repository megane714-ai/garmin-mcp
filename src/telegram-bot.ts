/**
 * Telegram as the way in: buttons and short messages instead of the browser pages.
 *
 *  - POST /telegram/webhook: Telegram sends every message and button press here. Only the configured chat is answered, and only with
 *    the secret token that /telegram/setup registered (derived from the bot token and the admin password: nothing new to store).
 *  - Words the bot understands: メニュー, 提案, 部位, 予定, 設定, 取消, and gym lines such as "レッグプレス 100kg×12,12,10".
 *  - Buttons: adopt / skip a proposal, choose the muscle group of an exercise, toggle the busy slots and gym days of next week.
 * Pages that need the browser are sent as links (the site address is kept in KV when /telegram/setup runs).
 */
import { effectiveWeek, savePlanWeekEverywhere } from "./calendar";
import {
  aliasKey,
  buildNextWeekPlan,
  cleanBusy,
  DEFAULT_ROUTINE,
  groupOfExercise,
  inferGymDays,
  loadGoals,
  loadGroupOverrides,
  loadGroupPlacement,
  loadGroupTargets,
  loadPlanWeek,
  loadRoutine,
  loadWorkout,
  loadWorkoutsNamed,
  manualId,
  MANUAL_GROUPS,
  mergeManualWorkout,
  nextMondayAfter,
  parseGymLines,
  placementOf,
  renderNextWeekPlan,
  saveGroupOverrides,
  saveWorkout,
  shiftDate,
  SLOT_LABEL,
  SLOTS,
  EXPECTED_GROUPS,
  adviseExercises,
  loadExerciseSettings,
  saveExerciseSettings,
  type ExerciseAdvice,
  type ExerciseSettings,
  type BusyMap,
  type KvLike,
  type ReportFacts,
  type Slot,
  type StoredExercise,
  type StoredWorkout,
} from "./weekly-report";
import { applyGoalSuggestions, applyTargetSuggestions, dismissSuggestion, loadSuggestions, resetShortGoal, unclassifiedDetails, unclassifiedExercises } from "./auto-suggest";
import { japanTime } from "./report-settings";
import { currentDayBrief, currentInsights, currentPlanUpdates } from "./home";
import { describeRecord } from "./insights";
import { applyAnswer, describeQuestion, exerciseState, HOLD_DAYS, pendingQuestions, questionFor } from "./questions";
import { describePlanUpdate, planUpdateKey, planUpdateValue } from "./plan-updates";
import { addGoalSuggestion, longGoalFromBodyComp, weeklySessions } from "./auto-suggest";
import { describeRead, evaluateBodyComp, extractBodyComp, loadBodyComps, normalizeBodyComp, saveBodyComp, type BodyComp } from "./bodycomp";

export interface BotEnv {
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_CHAT_ID?: string;
  MCP_ADMIN_PASSWORD?: string;
  GEMINI_API_KEY?: string;
  GEMINI_MODEL?: string;
}
export type TgResult = { ok: boolean; result?: unknown; description?: string };
export type TgCall = (method: string, body: Record<string, unknown>) => Promise<TgResult>;
type Json = Record<string, unknown>;
type Button = { text: string; callback_data?: string; url?: string };
type Markup = { inline_keyboard: Button[][] };

const ORIGIN_KEY = "tg:origin";
const PENDING_KEY = "tg:pending";
const UNCLASSIFIED_KEY = "tg:unclassified";
const UNDO_KEY = "tg:undo";
const BODYCOMP_KEY = "tg:bodycomp"; // + ":" + date: one waiting record per measurement date
const BODYCOMP_LOCK = "tg:bodycomp-lock";
const LAST_UPDATE_KEY = "tg:last-update-id";
const WEEKDAYS = ["日", "月", "火", "水", "木", "金", "土"];
const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0];
const GROUP_CHOICES = MANUAL_GROUPS; // 胸 背中 肩 脚 二頭筋 三頭筋 腹 その他

export function makeTgCall(token: string, fetchImpl: typeof fetch = fetch): TgCall {
  return async (method, body) => {
    const response = await fetchImpl(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    return (await response.json().catch(() => ({ ok: false }))) as TgResult;
  };
}

/** The secret Telegram sends back with every update. Derived, so no new secret has to be registered. */
export async function webhookSecret(env: BotEnv): Promise<string> {
  const data = new TextEncoder().encode(`tg-webhook:${env.TELEGRAM_BOT_TOKEN ?? ""}:${env.MCP_ADMIN_PASSWORD ?? ""}`);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  return Array.from(digest.slice(0, 24), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Points Telegram at this Worker and remembers the site address (for the links in reports and the 設定 button). */
export async function registerWebhook(env: BotEnv, kv: KvLike, origin: string, call?: TgCall): Promise<{ ok: boolean; detail: string }> {
  if (!env.TELEGRAM_BOT_TOKEN) return { ok: false, detail: "TELEGRAM_BOT_TOKEN が、サーバーに見つかりません。" };
  const api = call ?? makeTgCall(env.TELEGRAM_BOT_TOKEN);
  const res = await api("setWebhook", {
    url: `${origin}/telegram/webhook`,
    secret_token: await webhookSecret(env),
    allowed_updates: ["message", "callback_query"],
    drop_pending_updates: true,
  });
  if (!res.ok) return { ok: false, detail: `Telegramが受け付けませんでした：${res.description ?? "不明なエラー"}` };
  await kv.put(ORIGIN_KEY, origin);
  await api("setMyCommands", {
    commands: [
      { command: "menu", description: "メニューを開く" },
      { command: "suggest", description: "提案を見る" },
      { command: "parts", description: "種目の部位を選ぶ" },
      { command: "plan", description: "来週の予定を変える" },
      { command: "goals", description: "目標を見る・今週の目標を作る" },
      { command: "body", description: "体組成の評価を見る" },
      { command: "ask", description: "種目の確認（レストポーズ・上限重量）" },
      { command: "links", description: "設定ページのリンク" },
      { command: "undo", description: "直前のジム記録を取り消す" },
    ],
  });
  return { ok: true, detail: "Telegramの受信設定が完了しました。ボットに「メニュー」と送ってみてください。" };
}

export async function siteOrigin(kv: KvLike): Promise<string | null> {
  return (await kv.get(ORIGIN_KEY)) || null;
}

/** "/report/suggest" in a report text becomes a full address (Telegram makes it tappable). */
export function linkify(text: string, origin: string | null): string {
  if (!origin) return text;
  return text.replace(/(^|[^\w/:.])(\/report\/[a-z]+)/g, (_m, pre: string, path: string) => `${pre}${origin}${path}`);
}

/** Buttons added under a report that has proposals or requests. */
export function reportButtons(text: string, origin: string | null): Markup | null {
  if (!/■AIからの提案|■設定のお願い/.test(text)) return origin ? { inline_keyboard: [[{ text: "ホームを開く", url: `${origin}/report/home` }]] } : null;
  const row: Button[] = [{ text: "提案を見る", callback_data: "cmd:suggest" }];
  if (/■設定のお願い/.test(text)) row.push({ text: "部位を選ぶ", callback_data: "cmd:parts" });
  const rows: Button[][] = [row];
  if (origin) rows.push([{ text: "設定ページを開く", url: `${origin}/report/suggest` }, { text: "ホームを開く", url: `${origin}/report/home` }]);
  return { inline_keyboard: rows };
}

// ---------------------------------------------------------------- Helpers

const chunk = <T>(items: T[], size: number): T[][] => {
  const rows: T[][] = [];
  for (let i = 0; i < items.length; i += size) rows.push(items.slice(i, i + size));
  return rows;
};

const MENU_TEXT = `健康管理ボットです。ボタンか、次の言葉を送ってください。

・ジム記録：1行に1種目で送ります。例：
　レッグプレス 100kg×12,12,10
　ラットプルダウン 45kg 3x10
　日付は、先頭の行に「昨日」や「12/8」と書きます（なければ今日）
・提案：目標やセット数の提案を見る
・部位：部位が決まっていない種目を選ぶ
・予定：来週の予定を変える
・目標：いまの目標を見る／今週の短期目標を作る
・体組成：体組成計の用紙の写真を送ると、数値を読み取って評価します（「ファイルとして」送ると、より正確です）。「体組成」と送ると、前回の評価を見られます
・種目：レストポーズの有無や、マシンの重量の上限を確認する（レポートのあとに、自動でも聞きます）
・設定：設定ページのリンク
・取消：直前のジム記録を取り消す`;

function menuMarkup(): Markup {
  return {
    inline_keyboard: [
      [{ text: "提案を見る", callback_data: "cmd:suggest" }, { text: "部位を選ぶ", callback_data: "cmd:parts" }],
      [{ text: "来週の予定を変える", callback_data: "cmd:plan" }, { text: "種目の確認", callback_data: "cmd:ask" }],
      [{ text: "設定ページ", callback_data: "cmd:links" }],
    ],
  };
}

/** Work only the Worker side can do (it needs Garmin): injected by the route so this file stays free of it. */
export interface BotHooks {
  refreshSuggestions?: () => Promise<void>;
}

interface Ctx {
  hooks?: BotHooks;
  env: BotEnv;
  kv: KvLike;
  call: TgCall;
  now: Date;
  chatId: string;
  fetchImpl: typeof fetch;
}

const send = (ctx: Ctx, text: string, markup?: Markup): Promise<TgResult> =>
  ctx.call("sendMessage", { chat_id: ctx.chatId, text, disable_web_page_preview: true, ...(markup ? { reply_markup: markup } : {}) });

// ---------------------------------------------------------------- Gym log by message

interface PendingItem {
  exercise: string;
  sets: StoredExercise["sets"];
  group: string | null;
}
interface Pending {
  date: string;
  items: PendingItem[];
}

function resolveDate(word: string, today: string): string | null {
  if (word === "今日") return today;
  if (word === "昨日") return shiftDate(today, -1);
  if (word === "おととい" || word === "一昨日") return shiftDate(today, -2);
  const m = /^(\d{1,2})\/(\d{1,2})$/.exec(word);
  if (!m) return null;
  const mm = String(Number(m[1])).padStart(2, "0");
  const dd = String(Number(m[2])).padStart(2, "0");
  let candidate = `${today.slice(0, 4)}-${mm}-${dd}`;
  if (candidate > today) candidate = `${Number(today.slice(0, 4)) - 1}-${mm}-${dd}`;
  return Number.isNaN(new Date(`${candidate}T00:00:00Z`).getTime()) || Number(m[1]) > 12 ? null : candidate;
}

/** Splits an optional date line off the front of a gym message. */
export function splitGymMessage(text: string, today: string): { date: string; body: string } | null {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return null;
  const head = /^(今日|昨日|おととい|一昨日|\d{1,2}\/\d{1,2})?\s*(?:ジム|体育館)?$/.exec(lines[0]!);
  if (head && lines.length > 1) {
    const date = head[1] ? resolveDate(head[1], today) : today;
    return date ? { date, body: lines.slice(1).join("\n") } : null;
  }
  return { date: today, body: lines.join("\n") };
}

async function finishGymLog(ctx: Ctx, pending: Pending): Promise<void> {
  const byGroup = new Map<string, StoredExercise[]>();
  for (const item of pending.items) {
    const group = item.group ?? "その他";
    byGroup.set(group, [...(byGroup.get(group) ?? []), { exercise: item.exercise, category: null, sets: item.sets }]);
  }
  const undo: { id: string; previous: StoredWorkout | null }[] = [];
  const lines: string[] = [];
  for (const [group, exercises] of byGroup) {
    const id = manualId(pending.date, group);
    const previous = await loadWorkout(ctx.kv, id);
    undo.push({ id, previous });
    await saveWorkout(ctx.kv, mergeManualWorkout(previous, pending.date, group, exercises));
    lines.push(`・${group}：${exercises.map((e) => `${e.exercise} ${e.sets.length}セット`).join("、")}`);
  }
  await ctx.kv.put(UNDO_KEY, JSON.stringify(undo), { expirationTtl: 7 * 86400 });
  await ctx.kv.put(PENDING_KEY, "", { expirationTtl: 60 });
  await send(ctx, `✅ ${pending.date.slice(5).replace("-", "/")} のジム記録を保存しました。次のレポートに入ります。\n${lines.join("\n")}\n\n間違えたときは、「取消」と送ってください。`);
}

async function askNextGroup(ctx: Ctx, pending: Pending): Promise<void> {
  const index = pending.items.findIndex((i) => i.group === null);
  if (index < 0) return finishGymLog(ctx, pending);
  await ctx.kv.put(PENDING_KEY, JSON.stringify(pending), { expirationTtl: 86400 });
  const buttons = GROUP_CHOICES.map((g) => ({ text: g, callback_data: `pg:${index}:${g}` }));
  await send(ctx, `「${pending.items[index]!.exercise}」は、どの部位ですか？（選ぶと、次からは自動で同じ部位にします）`, { inline_keyboard: chunk(buttons, 4) });
}

async function handleGymText(ctx: Ctx, text: string): Promise<boolean> {
  const today = japanTime(ctx.now).date;
  const split = splitGymMessage(text, today);
  if (!split) {
    await send(ctx, "日付が読み取れませんでした。「昨日」または「12/8」の形で、先頭の行に書いてください。");
    return true;
  }
  const parsed = parseGymLines(split.body);
  // text with no gym line at all is not a gym message: let the caller show the menu
  if (!parsed.exercises.length) {
    if (!parsed.errors.length || !/\d/.test(split.body)) return false;
    await send(ctx, `読み取れませんでした。何も保存していません。\n・${parsed.errors.join("\n・")}\n\n形：「レッグプレス 100kg×12,12,10」（1行に1種目。重さ・回数が必要です）`);
    return true;
  }
  if (parsed.errors.length) {
    await send(ctx, `読み取れない行があります。何も保存していません。\n・${parsed.errors.join("\n・")}\n\n形：「レッグプレス 100kg×12,12,10」（1行に1種目）`);
    return true;
  }
  const overrides = await loadGroupOverrides(ctx.kv);
  const items: PendingItem[] = parsed.exercises.map((e) => {
    const group = groupOfExercise(e.exercise, e.category, overrides);
    return { exercise: e.exercise, sets: e.sets, group: group === "その他" ? null : group };
  });
  await askNextGroup(ctx, { date: split.date, items });
  return true;
}

async function undoLastGymLog(ctx: Ctx): Promise<void> {
  try {
    const undo = JSON.parse((await ctx.kv.get(UNDO_KEY)) ?? "[]") as { id: string; previous: StoredWorkout | null }[];
    if (!undo.length) {
      await send(ctx, "取り消せるジム記録がありません。");
      return;
    }
    for (const u of undo) {
      const restore: StoredWorkout =
        u.previous ?? { activityId: u.id, date: u.id.replace(/^manual-(\d{4}-\d{2}-\d{2})-.*$/, "$1"), name: u.id.replace(/^manual-\d{4}-\d{2}-\d{2}-/, ""), exercises: [], source: "manual" };
      await saveWorkout(ctx.kv, restore);
    }
    await ctx.kv.put(UNDO_KEY, "[]");
    await send(ctx, "直前のジム記録を取り消しました。");
  } catch {
    await send(ctx, "取り消せませんでした。");
  }
}

// ---------------------------------------------------------------- Proposals and muscle groups

async function showSuggestions(ctx: Ctx): Promise<void> {
  let s = await loadSuggestions(ctx.kv);
  // none made today yet: make them now (the weekly report makes them too)
  if ((!s || s.madeOn !== japanTime(ctx.now).date) && ctx.hooks?.refreshSuggestions) {
    await send(ctx, "直近の記録から、提案を作っています。少し待ってください。");
    try {
      await ctx.hooks.refreshSuggestions();
    } catch {
      // fall back to what is stored
    }
    s = await loadSuggestions(ctx.kv);
  }
  let shown = 0;
  for (const t of s?.targets ?? []) {
    shown += 1;
    await send(ctx, `${t.group}の週のセット数：${t.from}→${t.to}\n${t.reason}`, {
      inline_keyboard: [[{ text: "採用する", callback_data: `sg:t:${t.group}` }, { text: "見送る", callback_data: `sx:t:${t.group}` }]],
    });
  }
  for (const g of s?.goals ?? []) {
    shown += 1;
    await send(ctx, `${g.level === "mid" ? "中期" : g.level === "long" ? "長期" : "短期"}目標の案：${g.goal.title}\n${g.goal.startDate}〜${g.goal.endDate}\n${g.goal.details ?? ""}\n${g.reason}`, {
      inline_keyboard: [[{ text: "採用する", callback_data: `sg:g:${g.level}` }, { text: "見送る", callback_data: `sx:g:${g.level}` }]],
    });
  }
  if (!shown) await send(ctx, "いまの提案はありません。週報を作ると、直近の記録から更新されます。");
}

async function showUnclassified(ctx: Ctx): Promise<void> {
  const today = japanTime(ctx.now).date;
  const recent = await loadWorkoutsNamed(ctx.kv, shiftDate(today, -56));
  const names = unclassifiedExercises(recent, today).slice(0, 8);
  const details = unclassifiedDetails(recent, today);
  await ctx.kv.put(UNCLASSIFIED_KEY, JSON.stringify(names), { expirationTtl: 7 * 86400 });
  if (!names.length) {
    await send(ctx, "部位が決まっていない種目は、ありません。");
    return;
  }
  for (const [i, name] of names.entries()) {
    const buttons = GROUP_CHOICES.filter((g) => g !== "その他").map((g) => ({ text: g, callback_data: `gp:${i}:${g}` }));
    await send(ctx, `「${name}」は、どの部位ですか？${details[name] ? `\n${details[name]}` : ""}`, { inline_keyboard: chunk(buttons, 4) });
  }
}

// ---------------------------------------------------------------- Next week's plan

interface PlanState {
  weekStart: string;
  busy: BusyMap;
  gymDays: number[];
}

async function planState(ctx: Ctx): Promise<PlanState> {
  const today = japanTime(ctx.now).date;
  const weekStart = nextMondayAfter(today);
  const old = await loadPlanWeek(ctx.kv);
  const saved = await effectiveWeek(ctx.kv, weekStart, old);
  const routine = await loadRoutine(ctx.kv);
  // gym days: the ones declared; if none were declared for that week (and the person did not clear them on purpose), the usual weekdays from the history
  const explicit = !!saved && (saved.gymDays.length > 0 || old?.weekStart === weekStart);
  let gymDays = saved?.gymDays ?? [];
  if (!explicit) {
    const placement = await loadGroupPlacement(ctx.kv);
    const wanted = Math.max(1, ...EXPECTED_GROUPS.map((g) => placementOf(placement, g).gym));
    gymDays = inferGymDays(await loadWorkoutsNamed(ctx.kv, shiftDate(today, -56)), today, wanted);
  }
  return { weekStart, busy: cleanBusy(saved ? saved.busy : (routine ?? DEFAULT_ROUTINE)), gymDays };
}

export function planMarkup(state: PlanState): Markup {
  const rows: Button[][] = WEEK_ORDER.map((d) => SLOTS.map((slot) => ({
    text: `${WEEKDAYS[d]}・${SLOT_LABEL[slot]} ${state.busy[String(d)]!.includes(slot) ? "×" : "○"}`,
    callback_data: `pl:b:${d}:${slot}`,
  })));
  rows.push(WEEK_ORDER.map((d) => ({ text: `${state.gymDays.includes(d) ? "✅" : ""}${WEEKDAYS[d]}`, callback_data: `pl:g:${d}` })));
  rows.push([{ text: "この予定で決める", callback_data: "pl:done" }]);
  return { inline_keyboard: rows };
}

const planIntro = (weekStart: string): string =>
  `${weekStart.slice(5).replace("-", "/")}〜${shiftDate(weekStart, 6).slice(5).replace("-", "/")} の予定です。\n時間帯のボタンは、○＝空き、×＝予定あり（押すと切り替わります）。\n一番下の行は、ジムに行ける日です（✅が付いた日）。`;

async function showPlanEditor(ctx: Ctx): Promise<void> {
  const state = await planState(ctx);
  await send(ctx, planIntro(state.weekStart), planMarkup(state));
}

async function showPlanResult(ctx: Ctx): Promise<void> {
  const today = japanTime(ctx.now).date;
  const state = await planState(ctx);
  await savePlanWeekEverywhere(ctx.kv, state);
  const [targets, placement, routine] = [await loadGroupTargets(ctx.kv), await loadGroupPlacement(ctx.kv), await loadRoutine(ctx.kv)];
  const plan = buildNextWeekPlan(today, state, routine, targets, placement, await loadWorkoutsNamed(ctx.kv, shiftDate(today, -56)));
  await send(ctx, renderNextWeekPlan({ nextWeek: plan } as unknown as ReportFacts));
}

// ---------------------------------------------------------------- Goals

async function showGoals(ctx: Ctx): Promise<void> {
  const goals = await loadGoals(ctx.kv);
  const label: [string, string][] = [["long", "長期"], ["mid", "中期"], ["short", "短期"]];
  const lines = label.map(([key, name]) => {
    const g = goals[key as "long" | "mid" | "short"];
    return g && g.title ? `・${name}：${g.title}（${g.startDate.slice(5).replace("-", "/")}〜${g.endDate.slice(5).replace("-", "/")}）` : `・${name}：未設定`;
  });
  await send(ctx, `いまの目標です。\n${lines.join("\n")}`, {
    inline_keyboard: [[{ text: "今週の短期目標を作る", callback_data: "cmd:short" }], [{ text: "提案を見る", callback_data: "cmd:suggest" }]],
  });
}

async function makeShortGoal(ctx: Ctx): Promise<void> {
  const today = japanTime(ctx.now).date;
  const goal = await resetShortGoal(ctx.kv, await loadWorkoutsNamed(ctx.kv, shiftDate(today, -56)), today);
  await send(ctx, `✅ 短期目標を設定しました。\n${goal.title}\n${goal.startDate}〜${goal.endDate}\n${goal.details ?? ""}`);
}

// ---------------------------------------------------------------- Questions about exercises (rest-pause, machine limit)

const ASK_KEY = "tg:ask";
const MAX_QUESTIONS_PER_RUN = 3;

/** Short stable code for an exercise name (callback data is limited to 64 bytes). */
function nameCode(name: string): string {
  let h = 2166136261;
  for (const ch of name) h = Math.imul(h ^ ch.codePointAt(0)!, 16777619) >>> 0;
  return h.toString(36);
}

async function rememberNames(kv: KvLike, names: string[]): Promise<void> {
  let map: Record<string, string> = {};
  try {
    map = JSON.parse((await kv.get(ASK_KEY)) ?? "{}") as Record<string, string>;
  } catch {
    map = {};
  }
  for (const n of names) map[nameCode(n)] = n;
  const keep = Object.entries(map).slice(-80);
  await kv.put(ASK_KEY, JSON.stringify(Object.fromEntries(keep)), { expirationTtl: 30 * 86400 });
}

async function askAbout(ctx: Ctx, only?: string, force = false): Promise<number> {
  const today = japanTime(ctx.now).date;
  const state = await exerciseState(ctx.kv, today);
  const list = state.advice.filter((a) => !only || a.exercise === only).sort((a, b) => b.lastDate.localeCompare(a.lastDate));
  let asked = 0;
  for (const a of list) {
    if (asked >= MAX_QUESTIONS_PER_RUN) break;
    const q = questionFor(a, state, today);
    if (!q) continue;
    // a question nobody answered is not repeated in every report: once in 3 days (the 種目 command asks anyway)
    const askedKey = `tg:asked:${nameCode(a.exercise)}:${q}`;
    const last = (await ctx.kv.get(askedKey)) ?? "";
    if (!force && last && last >= shiftDate(today, -3)) continue;
    await ctx.kv.put(askedKey, today, { expirationTtl: 10 * 86400 });
    await rememberNames(ctx.kv, [a.exercise]);
    const code = nameCode(a.exercise);
    if (q === "wu") {
      const question = describeQuestion(a, "wu", state);
      await send(ctx, question.text, { inline_keyboard: [question.options.map((o) => ({ text: o.label, callback_data: `ex:wu:${code}:${o.value}` }))] });
    } else if (q === "hd") {
      await send(ctx, `「${a.exercise}」の、重量の据え置き期間が終わりました（${a.currentWeightKg}kg、全セット${a.repRange[1]}回）。\n重量を上げてよいですか？`, {
        inline_keyboard: [[{ text: "上げる", callback_data: `ex:hd:${code}:0` }, { text: "もう4週間据え置く", callback_data: `ex:hd:${code}:1` }]],
      });
    } else if (q === "rp") {
      await send(ctx, `「${a.exercise}」（${a.lastDate.slice(5).replace("-", "/")}：${a.lastSets}）\nレストポーズ（短い小休止を挟んで、続けて回数を重ねること）を使いましたか？\n使う種目は、重量アップを提案しません。`, {
        inline_keyboard: [
          [{ text: "使った", callback_data: `ex:rp:${code}:1` }, { text: "使っていない", callback_data: `ex:rp:${code}:0` }],
          [{ text: "ストレートだが、重量は据え置く", callback_data: `ex:rp:${code}:2` }],
        ],
      });
    } else {
      await send(ctx, `「${a.exercise}」は、${a.currentWeightKg}kgで全セットが上限の${a.repRange[1]}回に届きました。\nこのまま重量アップを提案する前に確認します。マシンの重量は、まだ上げられますか？`, {
        inline_keyboard: [[{ text: "まだ上げられる", callback_data: `ex:mx:${code}:0` }, { text: `上限です（${a.currentWeightKg}kg）`, callback_data: `ex:mx:${code}:1` }]],
      });
    }
    asked += 1;
  }
  return asked;
}

async function askNow(ctx: Ctx): Promise<void> {
  const asked = await askAbout(ctx, undefined, true);
  // exercises set to rest-pause earlier: one tap to change them to "straight sets, weight held" (used when rest-pause only meant "do not raise yet")
  const settings = await loadExerciseSettings(ctx.kv);
  const rest = Object.entries(settings).filter(([, v]) => v.style === "restpause").map(([n]) => n).slice(0, 8);
  if (rest.length) {
    await rememberNames(ctx.kv, rest);
    await send(ctx, "レストポーズにしている種目です。実際はストレートで、重量を上げたくないだけの種目は、押すと「4週間、重量を据え置く」に切り替わります。", {
      inline_keyboard: rest.map((n) => [{ text: `${n.slice(0, 24)} → 据え置きに切り替え`, callback_data: `ex:sw:${nameCode(n)}:1` }]),
    });
  }
  if (!asked && !rest.length) await send(ctx, "いま確認したい種目は、ありません。");
}

/** After a report is sent: asks about the exercises that need an answer (at most 3), so no settings page has to be opened. */
export async function askExerciseQuestions(env: BotEnv, kv: KvLike, now: Date, call?: TgCall): Promise<number> {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return 0;
  const ctx: Ctx = { env, kv, call: call ?? makeTgCall(env.TELEGRAM_BOT_TOKEN), now, chatId: String(env.TELEGRAM_CHAT_ID), fetchImpl: (input, init) => fetch(input, init) };
  try {
    return await askAbout(ctx);
  } catch {
    return 0;
  }
}

const DIGEST_KEY = "tg:digest";

/**
 * One message in the morning instead of many: how many questions wait in the app, and which plans got new weights.
 * The questions are answered with buttons on the home screen. Sent at most once a day, and only when there is something to say.
 */
export async function notifyDigest(env: BotEnv, kv: KvLike, now: Date, call?: TgCall): Promise<boolean> {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return false;
  try {
    const today = japanTime(now).date;
    if ((await kv.get(DIGEST_KEY)) === today) return false;
    const questions = await pendingQuestions(kv, today);
    const updates = await currentPlanUpdates(kv, now);
    let told: Record<string, string> = {};
    try {
      told = JSON.parse((await kv.get(PLAN_NOTICE_KEY)) ?? "{}") as Record<string, string>;
    } catch {
      told = {};
    }
    const fresh = updates.filter((u) => told[planUpdateKey(u)] !== planUpdateValue(u));
    let insights: Awaited<ReturnType<typeof currentInsights>> = { records: [], deload: { suggest: false, stalled: [], badDays: 0, message: null } };
    try {
      insights = await currentInsights(kv, now);
    } catch {
      // the notice goes without them
    }
    const toldRecords = (await kv.get("tg:records")) ?? "";
    const newRecords = insights.records.filter((r) => !toldRecords.split("|").includes(`${r.exercise}@${r.date}`));
    const deloadDue = insights.deload.suggest && (await kv.get("tg:deload")) !== weekKey(today);
    if (!questions.length && !updates.length && !newRecords.length && !deloadDue) return false;
    const ctx: Ctx = { env, kv, call: call ?? makeTgCall(env.TELEGRAM_BOT_TOKEN), now, chatId: String(env.TELEGRAM_CHAT_ID), fetchImpl: (input, init) => fetch(input, init) };
    const origin = await siteOrigin(kv);
    const lines = ["確認があります。"];
    if (questions.length) lines.push(`・種目の確認：${questions.length}件（ホームでボタンを押すだけです）`);
    const waiting = updates.length - fresh.length;
    if (waiting > 0) lines.push(`・ワークアウトの更新が、まだ済んでいません：${waiting}件（ホームのワークアウトで、更新したら「更新した」を押してください）`);
    if (fresh.length) lines.push(`・ワークアウトの重量更新：${fresh.length}件\n${fresh.slice(0, 4).map(describePlanUpdate).join("\n")}${fresh.length > 4 ? `\n　ほか${fresh.length - 4}件` : ""}`);
    if (newRecords.length) lines.push(`・自己ベスト更新：${newRecords.length}種目\n${newRecords.slice(0, 3).map(describeRecord).join("\n")}`);
    if (deloadDue && insights.deload.message) lines.push(`・軽い週の提案：詳しくはホームで`);
    try {
      lines.push(`\n${(await currentDayBrief(kv, now)).join("\n")}`);
    } catch {
      // the notice goes without the day's plans
    }
    const brief = await kv.get(`coach:brief:${today}`);
    if (brief) lines.push(`\n今日の一言：${brief}`);
    await send(ctx, lines.join("\n"), origin ? { inline_keyboard: [[{ text: "ホームを開く", url: `${origin}/report/home` }]] } : undefined);
    for (const u of fresh) told[planUpdateKey(u)] = planUpdateValue(u);
    await kv.put(PLAN_NOTICE_KEY, JSON.stringify(told), { expirationTtl: 90 * 86400 });
    await kv.put(DIGEST_KEY, today, { expirationTtl: 3 * 86400 });
    if (newRecords.length) await kv.put("tg:records", [...toldRecords.split("|").filter(Boolean), ...newRecords.map((r) => `${r.exercise}@${r.date}`)].slice(-40).join("|"), { expirationTtl: 30 * 86400 });
    if (deloadDue) await kv.put("tg:deload", weekKey(today), { expirationTtl: 14 * 86400 });
    return true;
  } catch {
    return false;
  }
}

const PLAN_NOTICE_KEY = "tg:planupd";

/** The Monday of the week, so a suggestion is sent once a week at most. */
const weekKey = (date: string): string => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
};

/** After a report: tells which Garmin plans show an old weight (once per change, not in every report). */
export async function notifyPlanUpdates(env: BotEnv, kv: KvLike, now: Date, call?: TgCall): Promise<number> {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return 0;
  try {
    const updates = await currentPlanUpdates(kv, now);
    let told: Record<string, string> = {};
    try {
      told = JSON.parse((await kv.get(PLAN_NOTICE_KEY)) ?? "{}") as Record<string, string>;
    } catch {
      told = {};
    }
    const fresh = updates.filter((u) => told[planUpdateKey(u)] !== planUpdateValue(u));
    if (!fresh.length) return 0;
    const ctx: Ctx = { env, kv, call: call ?? makeTgCall(env.TELEGRAM_BOT_TOKEN), now, chatId: String(env.TELEGRAM_CHAT_ID), fetchImpl: (input, init) => fetch(input, init) };
    const origin = await siteOrigin(kv);
    await send(ctx, `ワークアウトの重量を更新してください。\nGarmin Connectのワークアウトは、実績が自動では反映されないため、次回も古い重量が出ます。\n\n${fresh.slice(0, 8).map(describePlanUpdate).join("\n")}${fresh.length > 8 ? `\nほか${fresh.length - 8}件` : ""}`, origin ? { inline_keyboard: [[{ text: "ホームで成績を見る", url: `${origin}/report/home` }]] } : undefined);
    for (const u of fresh) told[planUpdateKey(u)] = planUpdateValue(u);
    await kv.put(PLAN_NOTICE_KEY, JSON.stringify(told), { expirationTtl: 90 * 86400 });
    return fresh.length;
  } catch {
    return 0;
  }
}

async function handleExerciseAnswer(ctx: Ctx, query: Json, part: string[], answer: (t?: string) => Promise<TgResult>): Promise<void> {
  let names: Record<string, string> = {};
  try {
    names = JSON.parse((await ctx.kv.get(ASK_KEY)) ?? "{}") as Record<string, string>;
  } catch {
    names = {};
  }
  const name = names[part[2] ?? ""];
  const today = japanTime(ctx.now).date;
  if (!name) return void (await answer("もう一度、「種目」と送ってください"));
  const done = await applyAnswer(ctx.kv, today, name, part[1] ?? "", part[3] ?? "");
  if (done === null) return void (await answer("重量が見つかりませんでした"));
  await answer("記録しました");
  await editDone(ctx, query, done);
  if (part[1] === "rp" || part[1] === "wu") await askAbout(ctx, name, true); // the next question for the same exercise, if any
}

// ---------------------------------------------------------------- Body composition sheet (photo)

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/** The id and type of the image in a message (a photo, or an image sent as a file), or null. */
export function imageOf(message: Json): { fileId: string; mime: string; group?: string } | null {
  const group = typeof message.media_group_id === "string" ? message.media_group_id : undefined;
  const found = rawImageOf(message);
  return found ? { ...found, group } : null;
}

function rawImageOf(message: Json): { fileId: string; mime: string } | null {
  const photo = message.photo;
  if (Array.isArray(photo) && photo.length) {
    const biggest = photo[photo.length - 1] as Json;
    if (typeof biggest.file_id === "string") return { fileId: biggest.file_id, mime: "image/jpeg" };
  }
  const doc = message.document as Json | undefined;
  if (doc && typeof doc.file_id === "string" && typeof doc.mime_type === "string" && doc.mime_type.startsWith("image/")) return { fileId: doc.file_id, mime: doc.mime_type };
  return null;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Photos sent together arrive as separate updates at the same moment. Read one at a time, so the AI is not flooded. */
async function takeTurn(ctx: Ctx): Promise<void> {
  const deadline = Date.now() + 100_000;
  const mine = Math.random().toString(36).slice(2);
  while (Date.now() < deadline) {
    const [token, until] = ((await ctx.kv.get(BODYCOMP_LOCK)) ?? "").split(":");
    if (!token || Number(until) < Date.now()) {
      await ctx.kv.put(BODYCOMP_LOCK, `${mine}:${Date.now() + 70_000}`, { expirationTtl: 120 });
      await sleep(400 + Math.floor(Math.random() * 600));
      if (((await ctx.kv.get(BODYCOMP_LOCK)) ?? "").startsWith(`${mine}:`)) return; // nobody wrote after us: our turn
    }
    await sleep(2500 + Math.floor(Math.random() * 1500));
  }
}

async function handleBodyCompImage(ctx: Ctx, image: { fileId: string; mime: string; group?: string }): Promise<void> {
  const token = ctx.env.TELEGRAM_BOT_TOKEN ?? "";
  let announce = true;
  if (image.group) {
    const key = `tg:mg:${image.group}`;
    const mine = Math.random().toString(36).slice(2);
    announce = !(await ctx.kv.get(key));
    if (announce) {
      await ctx.kv.put(key, mine, { expirationTtl: 3600 });
      await sleep(300 + Math.floor(Math.random() * 500));
      announce = (await ctx.kv.get(key)) === mine; // photos sent together reach us at once: only the last writer announces
    }
  }
  if (announce) await send(ctx, image.group ? "写真を1枚ずつ順番に読み取ります。1枚あたり30秒ほどかかります。" : "体組成の用紙を読み取っています。30秒ほどかかります。");
  if (image.group) await takeTurn(ctx);
  try {
    await readBodyCompImage(ctx, image, token);
  } catch (error) {
    const reason = error instanceof Error ? error.message.replace(token, "").slice(0, 100) : "不明";
    console.log({ event: "bodycomp_read", outcome: "error", message: reason });
    await send(ctx, `読み取りの途中で止まりました（${reason}）。少し待って、もう一度送ってください。`).catch(() => undefined);
  } finally {
    if (image.group) await ctx.kv.put(BODYCOMP_LOCK, ":0", { expirationTtl: 60 });
  }
}

async function readBodyCompImage(ctx: Ctx, image: { fileId: string; mime: string }, token: string): Promise<void> {
  const meta = await ctx.call("getFile", { file_id: image.fileId });
  const path = (meta.result as Json | undefined)?.file_path;
  if (!meta.ok || typeof path !== "string") return void (await send(ctx, "写真を受け取れませんでした。もう一度、送ってください。"));
  const file = await ctx.fetchImpl(`https://api.telegram.org/file/bot${token}/${path}`, { signal: AbortSignal.timeout(20_000) });
  if (!file.ok) return void (await send(ctx, "写真を受け取れませんでした。もう一度、送ってください。"));
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.length > 15 * 1024 * 1024) return void (await send(ctx, "写真が大きすぎます。"));
  const read = await extractBodyComp(ctx.env, toBase64(bytes), image.mime, ctx.fetchImpl);
  if (!read.ok) return void (await send(ctx, `${read.error}\n明るい場所で、用紙全体が写るように撮り直して、もう一度送ってください（「ファイルとして」送ると、より正確です）。`));
  const { record, problems } = normalizeBodyComp(read.raw, japanTime(ctx.now).date);
  if (!record) return void (await send(ctx, `用紙の数値を、読み取りきれませんでした。\n・${problems.join("\n・")}\n撮り直して、もう一度送ってください。`));
  await ctx.kv.put(`${BODYCOMP_KEY}:${record.date}`, JSON.stringify(record), { expirationTtl: 86400 });
  const warn = problems.length ? `\n\n⚠️ 読み間違いの可能性があります：\n・${problems.join("\n・")}` : "";
  await send(ctx, `${record.date} の測定を読み取りました。用紙と合っていますか？\n${describeRead(record)}${warn}`, {
    inline_keyboard: [[{ text: "この内容で保存する", callback_data: `bc:save:${record.date}` }, { text: "破棄する", callback_data: `bc:drop:${record.date}` }]],
  });
}

async function saveBodyCompFromPending(ctx: Ctx, date: string): Promise<string | null> {
  const raw = await ctx.kv.get(`${BODYCOMP_KEY}:${date}`);
  if (!raw) return null;
  const record = JSON.parse(raw) as BodyComp;
  const all = await saveBodyComp(ctx.kv, record);
  await ctx.kv.put(`${BODYCOMP_KEY}:${date}`, "", { expirationTtl: 60 });
  const index = all.findIndex((r) => r.date === record.date);
  const previous = index > 0 ? all[index - 1]! : null;
  const today = japanTime(ctx.now).date;
  const sessions = weeklySessions(await loadWorkoutsNamed(ctx.kv, shiftDate(today, -56)), today);
  if (index === all.length - 1) await addGoalSuggestion(ctx.kv, today, longGoalFromBodyComp(record, today, sessions));
  return evaluateBodyComp(record, previous);
}

async function showBodyComp(ctx: Ctx): Promise<void> {
  const all = await loadBodyComps(ctx.kv);
  const latest = all[all.length - 1];
  if (!latest) {
    await send(ctx, "体組成の測定結果が、まだ登録されていません。体組成計の用紙の写真を送ってください（「ファイルとして」送ると、より正確です）。");
    return;
  }
  await send(ctx, evaluateBodyComp(latest, all.length > 1 ? all[all.length - 2]! : null));
}

// ---------------------------------------------------------------- Links

const LINKS: [string, string][] = [
  ["ホーム（成績の一覧）", "/report/home"],
  ["送信の設定", "/report/settings"],
  ["提案", "/report/suggest"],
  ["目標", "/report/goals"],
  ["部位の目標", "/report/targets"],
  ["来週の予定", "/report/plan"],
  ["種目の設定", "/report/exercises"],
  ["ジム記録", "/report/log"],
  ["実行", "/report/run"],
];

async function showLinks(ctx: Ctx): Promise<void> {
  const origin = await siteOrigin(ctx.kv);
  if (!origin) {
    await send(ctx, "サイトのアドレスが、まだ登録されていません。ブラウザで /telegram/setup を一度開いてください。");
    return;
  }
  await send(ctx, "ブラウザで開くページです。パスワードの入力が必要です。", { inline_keyboard: chunk(LINKS.map(([text, path]) => ({ text, url: `${origin}${path}` })), 2) });
}

// ---------------------------------------------------------------- Dispatch

const COMMANDS: [RegExp, (ctx: Ctx) => Promise<void>][] = [
  [/^\/?(start|menu|help)(@\w+)?$|^(メニュー|ヘルプ|はじめ|使い方)$/i, (ctx) => send(ctx, MENU_TEXT, menuMarkup()).then(() => undefined)],
  [/^\/?(suggest)(@\w+)?$|^提案$/i, showSuggestions],
  [/^\/?(parts)(@\w+)?$|^部位$/i, showUnclassified],
  [/^\/?(plan)(@\w+)?$|^予定$/i, showPlanEditor],
  [/^\/?(goals)(@\w+)?$|^目標$/i, showGoals],
  [/^\/?(body)(@\w+)?$|^体組成$/i, showBodyComp],
  [/^\/?(ask)(@\w+)?$|^種目$/i, askNow],
  [/^\/?(links)(@\w+)?$|^(設定|ページ|リンク)$/i, showLinks],
  [/^\/?(undo)(@\w+)?$|^(取消|取り消し|取消し)$/i, undoLastGymLog],
];

async function handleMessage(ctx: Ctx, text: string): Promise<void> {
  const trimmed = text.trim();
  for (const [re, run] of COMMANDS) {
    if (re.test(trimmed)) return run(ctx);
  }
  if (await handleGymText(ctx, trimmed)) return;
  await send(ctx, "読み取れませんでした。「メニュー」と送ると、使い方が出ます。", menuMarkup());
}

async function editDone(ctx: Ctx, query: Json, text: string): Promise<void> {
  const message = query.message as Json | undefined;
  const messageId = message?.message_id;
  if (typeof messageId === "number") await ctx.call("editMessageText", { chat_id: ctx.chatId, message_id: messageId, text, reply_markup: { inline_keyboard: [] } });
}

async function handleCallback(ctx: Ctx, query: Json): Promise<void> {
  const data = String(query.data ?? "");
  const answer = (text?: string): Promise<TgResult> => ctx.call("answerCallbackQuery", { callback_query_id: query.id, ...(text ? { text } : {}) });
  const part = data.split(":");
  const today = japanTime(ctx.now).date;

  if (part[0] === "cmd") {
    await answer();
    if (part[1] === "suggest") return showSuggestions(ctx);
    if (part[1] === "parts") return showUnclassified(ctx);
    if (part[1] === "plan") return showPlanEditor(ctx);
    if (part[1] === "links") return showLinks(ctx);
    if (part[1] === "ask") return askNow(ctx);
    if (part[1] === "short") return makeShortGoal(ctx);
    return;
  }
  if (part[0] === "ex") return handleExerciseAnswer(ctx, query, part, answer);
  if (part[0] === "bc") {
    if (part[1] === "drop") {
      await ctx.kv.put(`${BODYCOMP_KEY}:${part[2] ?? ""}`, "", { expirationTtl: 60 });
      await answer("破棄しました");
      return editDone(ctx, query, "破棄しました。もう一度、写真を送ってください。");
    }
    const text = await saveBodyCompFromPending(ctx, part[2] ?? "");
    if (!text) return void (await answer("もう一度、写真を送ってください"));
    await answer("保存しました");
    await editDone(ctx, query, `✅ ${part[2] ?? ""} の体組成の測定結果を保存しました。`);
    await send(ctx, text);
    await send(ctx, "測定結果をもとに、長期目標の案を作りました。", { inline_keyboard: [[{ text: "提案を見る", callback_data: "cmd:suggest" }]] });
    return;
  }
  if (part[0] === "sg" || part[0] === "sx") {
    const kind = part[1] === "g" ? "goal" : "target";
    const key = part.slice(2).join(":");
    if (part[0] === "sg") {
      const n = kind === "goal" ? await applyGoalSuggestions(ctx.kv, [key as "long" | "mid" | "short"]) : await applyTargetSuggestions(ctx.kv, [key]);
      await answer(n ? "採用しました" : "すでにありません");
      return editDone(ctx, query, n ? `✅ 採用しました（${kind === "goal" ? "目標" : `${key}の週セット数`}）。` : "この提案は、すでにありません。");
    }
    await dismissSuggestion(ctx.kv, kind, key);
    await answer("見送りました");
    return editDone(ctx, query, "見送りました。");
  }
  if (part[0] === "gp") {
    const names = JSON.parse((await ctx.kv.get(UNCLASSIFIED_KEY)) ?? "[]") as string[];
    const name = names[Number(part[1])];
    const group = part[2] ?? "";
    if (!name || !MANUAL_GROUPS.includes(group)) return void (await answer("読み取れませんでした"));
    await saveGroupOverrides(ctx.kv, { ...(await loadGroupOverrides(ctx.kv)), [aliasKey(name)]: group });
    await answer("保存しました");
    return editDone(ctx, query, `✅ 「${name}」を${group}にしました。次のレポートから反映されます。`);
  }
  if (part[0] === "pg") {
    const raw = await ctx.kv.get(PENDING_KEY);
    const pending = raw ? (JSON.parse(raw) as Pending) : null;
    const item = pending?.items[Number(part[1])];
    const group = part[2] ?? "";
    if (!pending || !item || !MANUAL_GROUPS.includes(group)) return void (await answer("もう一度、記録を送ってください"));
    item.group = group;
    if (group !== "その他") await saveGroupOverrides(ctx.kv, { ...(await loadGroupOverrides(ctx.kv)), [aliasKey(item.exercise)]: group });
    await answer(`${group}にしました`);
    await editDone(ctx, query, `「${item.exercise}」→ ${group}`);
    return askNextGroup(ctx, pending);
  }
  if (part[0] === "pl") {
    if (part[1] === "done") {
      await answer("決めました");
      await editDone(ctx, query, "✅ 来週の予定を決めました。");
      return showPlanResult(ctx);
    }
    const state = await planState(ctx);
    if (part[1] === "b") {
      const day = String(Number(part[2]));
      const slot = part[3] as Slot;
      if (!SLOTS.includes(slot) || !state.busy[day]) return void (await answer());
      state.busy[day] = state.busy[day]!.includes(slot) ? state.busy[day]!.filter((s) => s !== slot) : [...state.busy[day]!, slot];
    } else if (part[1] === "g") {
      const day = Number(part[2]);
      state.gymDays = state.gymDays.includes(day) ? state.gymDays.filter((d) => d !== day) : [...state.gymDays, day];
    }
    await savePlanWeekEverywhere(ctx.kv, state);
    await answer();
    const message = query.message as Json | undefined;
    if (typeof message?.message_id === "number") await ctx.call("editMessageReplyMarkup", { chat_id: ctx.chatId, message_id: message.message_id, reply_markup: planMarkup(state) });
    return;
  }
  await answer();
  void today;
}

/** Handles one update from Telegram. Anything not from the configured chat is ignored. */
export async function handleUpdate(update: Json, env: BotEnv, kv: KvLike, call: TgCall, now = new Date(), hooks?: BotHooks, fetchImpl: typeof fetch = fetch): Promise<void> {
  const query = update.callback_query as Json | undefined;
  const message = (update.message as Json | undefined) ?? (query?.message as Json | undefined);
  const chat = message?.chat as Json | undefined;
  const chatId = chat?.id !== undefined ? String(chat.id) : "";
  if (!chatId || chatId !== String(env.TELEGRAM_CHAT_ID ?? "")) return;
  // called as a plain function: Workers refuse `fetch` when it is called as a method of another object (Illegal invocation)
  const ctx: Ctx = { env, kv, call, now, chatId, hooks, fetchImpl: (input, init) => fetchImpl(input, init) };
  if (query) return handleCallback(ctx, query);
  const image = update.message ? imageOf(update.message as Json) : null;
  if (image) return handleBodyCompImage(ctx, image);
  const text = (update.message as Json | undefined)?.text;
  if (typeof text === "string" && text.trim()) await handleMessage(ctx, text.slice(0, 2000));
}

/** POST /telegram/webhook. Always answers 200 once the secret is right, so Telegram does not resend the same update. */
export async function handleTelegramWebhook(request: Request, env: BotEnv, kv: KvLike, call?: TgCall, now = new Date(), hooks?: BotHooks, fetchImpl: typeof fetch = fetch): Promise<Response> {
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { Allow: "POST" } });
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID || !env.MCP_ADMIN_PASSWORD) return new Response("not configured", { status: 503 });
  const given = request.headers.get("X-Telegram-Bot-Api-Secret-Token") ?? "";
  const expected = await webhookSecret(env);
  let diff = given.length ^ expected.length;
  for (let i = 0; i < expected.length; i += 1) diff |= (given.charCodeAt(i) || 0) ^ expected.charCodeAt(i);
  if (diff !== 0) return new Response("forbidden", { status: 403 });
  try {
    const update = (await request.json()) as Json;
    // Telegram sends an update again when the answer is slow (reading a photo takes a while): skip one that was already taken
    const id = typeof update.update_id === "number" ? update.update_id : null;
    if (id !== null) {
      const last = Number((await kv.get(LAST_UPDATE_KEY)) ?? "0");
      if (id <= last) return new Response("ok", { status: 200 });
      await kv.put(LAST_UPDATE_KEY, String(id), { expirationTtl: 7 * 86400 });
    }
    await handleUpdate(update, env, kv, call ?? makeTgCall(env.TELEGRAM_BOT_TOKEN), now, hooks, fetchImpl);
  } catch (error) {
    console.log({ event: "telegram_webhook", outcome: "error", message: error instanceof Error ? error.message.slice(0, 120) : "unknown" });
  }
  return new Response("ok", { status: 200 });
}

// ---- END OF telegram-bot.ts ----
