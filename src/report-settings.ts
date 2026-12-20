/**
 * Training reports: when to send them.
 *
 * Two reports, each with its own schedule: the weekly report (the week's summary) and the daily
 * report (a short note after the day's training). /report/settings has a checkbox for each weekday,
 * the hour to send (Japan time) and an on/off switch for each, plus a "send a test message" button.
 * Changing anything needs the admin password. The schedules are kept in KV; the cron job calls
 * isReportDue() every few minutes and sends each report when it is due, once per day.
 */

import { appPage, sameText, sessionCookie, sessionValid } from "./app-frame";

export type ReportKind = "weekly" | "daily";
const KEYS: Record<ReportKind, { schedule: string; lastSent: string }> = {
  weekly: { schedule: "report:schedule", lastSent: "report:last-sent" },
  daily: { schedule: "report:daily-schedule", lastSent: "report:daily-last-sent" },
};
const FAIL_KEY = "report:settings-fails";
const MAX_FAILS = 5;
const LOCK_SECONDS = 900;
const DAY_NAMES = ["日", "月", "火", "水", "木", "金", "土"];
const JST_OFFSET_MS = 9 * 3600 * 1000;

export interface ReportEnv {
  MCP_ADMIN_PASSWORD?: string;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_CHAT_ID?: string;
}
export interface KvLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
}

export interface Schedule {
  enabled: boolean;
  /** 0 = Sunday ... 6 = Saturday */
  days: number[];
  /** Hour of day in Japan time (0-23): the report goes out from this hour on. */
  hour: number;
}

export const DEFAULT_SCHEDULES: Record<ReportKind, Schedule> = {
  weekly: { enabled: true, days: [6], hour: 21 },
  daily: { enabled: false, days: [], hour: 21 },
};

// ---------------------------------------------------------------- Morning summary (sleep and recovery numbers): on/off and weekdays

export interface MorningSchedule {
  enabled: boolean;
  /** 0 = Sunday ... 6 = Saturday */
  days: number[];
}
const MORNING_KEY = "summary:schedule";
const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];

export function normalizeMorning(value: unknown): MorningSchedule {
  const raw = (value ?? {}) as Partial<MorningSchedule>;
  const days = Array.isArray(raw.days) ? [...new Set(raw.days.map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort((a, b) => a - b) : EVERY_DAY;
  return { enabled: raw.enabled === undefined ? true : Boolean(raw.enabled), days };
}

/** Nothing saved = the old behaviour: every day. */
export async function loadMorningSchedule(kv: KvLike): Promise<MorningSchedule> {
  try {
    const stored = await kv.get(MORNING_KEY);
    return stored ? normalizeMorning(JSON.parse(stored)) : { enabled: true, days: [...EVERY_DAY] };
  } catch {
    return { enabled: true, days: [...EVERY_DAY] };
  }
}

/** weekday: 0 = Sunday ... 6 = Saturday. */
export async function morningSummaryAllowed(kv: KvLike, weekday: number): Promise<boolean> {
  const schedule = await loadMorningSchedule(kv);
  return schedule.enabled && schedule.days.includes(weekday);
}

// ---------------------------------------------------------------- Morning check (questions and plan updates in one message)

export interface DigestSchedule {
  enabled: boolean;
  /** Japan time. */
  hour: number;
  /** 0, 5, 10 ... 55 */
  minute: number;
}
const DIGEST_KEY = "digest:schedule";
const DEFAULT_DIGEST: DigestSchedule = { enabled: true, hour: 7, minute: 0 };

export function normalizeDigest(value: unknown): DigestSchedule {
  const raw = (value ?? {}) as Partial<DigestSchedule>;
  const hour = Number.isInteger(raw.hour) && (raw.hour as number) >= 0 && (raw.hour as number) <= 23 ? (raw.hour as number) : DEFAULT_DIGEST.hour;
  const minute = Number.isInteger(raw.minute) && (raw.minute as number) >= 0 && (raw.minute as number) <= 59 ? Math.floor((raw.minute as number) / 5) * 5 : DEFAULT_DIGEST.minute;
  return { enabled: raw.enabled === undefined ? true : Boolean(raw.enabled), hour, minute };
}

export async function loadDigestSchedule(kv: KvLike): Promise<DigestSchedule> {
  try {
    const stored = await kv.get(DIGEST_KEY);
    return stored ? normalizeDigest(JSON.parse(stored)) : { ...DEFAULT_DIGEST };
  } catch {
    return { ...DEFAULT_DIGEST };
  }
}

/** True from the chosen time of the day on (the message itself is sent once a day). */
export async function digestDue(kv: KvLike, now: Date): Promise<boolean> {
  const schedule = await loadDigestSchedule(kv);
  if (!schedule.enabled) return false;
  const jst = new Date(now.getTime() + 9 * 3600 * 1000);
  return jst.getUTCHours() * 60 + jst.getUTCMinutes() >= schedule.hour * 60 + schedule.minute;
}

// ---------------------------------------------------------------- Schedule

export function normalizeSchedule(value: unknown, kind: ReportKind = "weekly"): Schedule {
  const base = DEFAULT_SCHEDULES[kind];
  const raw = (value ?? {}) as Partial<Schedule>;
  const days = Array.isArray(raw.days)
    ? [...new Set(raw.days.map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort((a, b) => a - b)
    : base.days;
  const hour = Number.isInteger(raw.hour) && (raw.hour as number) >= 0 && (raw.hour as number) <= 23 ? (raw.hour as number) : base.hour;
  return { enabled: raw.enabled === undefined ? base.enabled : Boolean(raw.enabled), days, hour };
}

export async function loadSchedule(kv: KvLike, kind: ReportKind = "weekly"): Promise<Schedule> {
  const stored = await kv.get(KEYS[kind].schedule);
  if (!stored) return { ...DEFAULT_SCHEDULES[kind], days: [...DEFAULT_SCHEDULES[kind].days] };
  try {
    return normalizeSchedule(JSON.parse(stored), kind);
  } catch {
    return { ...DEFAULT_SCHEDULES[kind], days: [...DEFAULT_SCHEDULES[kind].days] };
  }
}

const pad = (n: number): string => String(n).padStart(2, "0");

/** The date, weekday and hour in Japan time. */
export function japanTime(now: Date): { date: string; weekday: number; hour: number } {
  const jst = new Date(now.getTime() + JST_OFFSET_MS);
  return {
    date: `${jst.getUTCFullYear()}-${pad(jst.getUTCMonth() + 1)}-${pad(jst.getUTCDate())}`,
    weekday: jst.getUTCDay(),
    hour: jst.getUTCHours(),
  };
}

/** True when a report should be sent now: a chosen weekday, at or after the chosen hour, not yet sent today. */
export async function isReportDue(kv: KvLike, now = new Date(), kind: ReportKind = "weekly"): Promise<boolean> {
  const schedule = await loadSchedule(kv, kind);
  if (!schedule.enabled || !schedule.days.length) return false;
  const jst = japanTime(now);
  if (!schedule.days.includes(jst.weekday) || jst.hour < schedule.hour) return false;
  return (await kv.get(KEYS[kind].lastSent)) !== jst.date;
}

/** Call after a report was sent, so the next cron tick does not send it again. */
export async function markReportSent(kv: KvLike, now = new Date(), kind: ReportKind = "weekly"): Promise<void> {
  await kv.put(KEYS[kind].lastSent, japanTime(now).date, { expirationTtl: 3 * 86400 });
}

export function describeSchedule(schedule: Schedule): string {
  if (!schedule.enabled) return "停止中";
  if (!schedule.days.length) return "曜日が未選択";
  return `${schedule.days.map((d) => DAY_NAMES[d]).join("・")}曜 ${schedule.hour}時`;
}

// ---------------------------------------------------------------- Telegram

/** Sends a plain-text Telegram message. Long text is cut at Telegram's 4096-character limit. */
/** Telegram takes at most 4096 characters per message: a longer text is split at section marks (■), then at blank lines, then by length. */
export function splitTelegramText(text: string, limit = 3900): string[] {
  if (text.length <= limit) return [text];
  const pieces = text.split(/\n(?=■)/).flatMap((block) => {
    if (block.length <= limit) return [block];
    return block.split(/\n\n/).flatMap((para) => (para.length <= limit ? [para] : para.match(new RegExp(`[\\s\\S]{1,${limit}}`, "g")) ?? []));
  });
  const chunks: string[] = [];
  for (const piece of pieces) {
    const last = chunks[chunks.length - 1];
    if (last !== undefined && last.length + 1 + piece.length <= limit) chunks[chunks.length - 1] = `${last}\n${piece}`;
    else chunks.push(piece);
  }
  return chunks;
}

/** Sends a plain-text Telegram message (several messages, in order, when it is too long for one). */
export async function sendTelegram(env: ReportEnv, text: string, replyMarkup?: unknown): Promise<{ ok: boolean; status: number; detail: string }> {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) {
    return { ok: false, status: 0, detail: "TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID が、サーバーに見つかりません。「ランタイム変数とシークレット」に登録されているか確認してください。" };
  }
  const chunks = splitTelegramText(text);
  try {
    let last: Response | null = null;
    for (let i = 0; i < chunks.length; i += 1) {
      const body = chunks.length > 1 ? `（${i + 1}/${chunks.length}）\n${chunks[i]}` : chunks[i];
      const response = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text: body, disable_web_page_preview: true, ...(replyMarkup && i === chunks.length - 1 ? { reply_markup: replyMarkup } : {}) }),
        signal: AbortSignal.timeout(15_000),
      });
      last = response;
      if (!response.ok) break;
    }
    if (last && last.ok) return { ok: true, status: last.status, detail: chunks.length > 1 ? `${chunks.length}通に分けて送信しました。` : "送信しました。" };
    const status = last?.status ?? 0;
    const hint = status === 401 ? "トークンが違います。" : status === 400 ? "チャットIDが違います。" : status === 403 ? "ボットに「開始」を押していません。" : "";
    return { ok: false, status, detail: `Telegramが拒否しました（HTTP ${status}）。${hint}` };
  } catch {
    return { ok: false, status: 0, detail: "Telegramに接続できませんでした。" };
  }
}

// ---------------------------------------------------------------- Page

const escapeHtml = (text: string): string =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

function page(body: string, status = 200): Response {
  return appPage("送信の設定", body.replace(/^<h1>[^<]*<\/h1>\s*/, ""), status);
}

const PASSWORD_BLOCK = `<h2>管理パスワード</h2>
<input type="password" name="password" autocomplete="current-password" required>`;

const LABELS: Record<ReportKind, { title: string; prefix: string }> = {
  weekly: { title: "週報（1週間のまとめ）", prefix: "w" },
  daily: { title: "日報（その日の簡易版）", prefix: "d" },
};

function scheduleSection(kind: ReportKind, schedule: Schedule): string {
  const { title, prefix } = LABELS[kind];
  const days = DAY_NAMES.map(
    (name, index) => `<label class="c"><input type="checkbox" name="${prefix}_day" value="${index}"${schedule.days.includes(index) ? " checked" : ""}><span>${name}曜日</span></label>`,
  ).join("");
  const hours = Array.from({ length: 24 }, (_, h) => `<option value="${h}"${h === schedule.hour ? " selected" : ""}>${h}時</option>`).join("");
  return `<h2>${title}</h2>
<p>現在の設定：<strong>${escapeHtml(describeSchedule(schedule))}</strong></p>
<label class="c"><input type="checkbox" name="${prefix}_enabled" value="1"${schedule.enabled ? " checked" : ""}><span>有効にする</span></label>
${days}
<label>送る時刻（日本時間）<select name="${prefix}_hour">${hours}</select></label>`;
}

function morningSection(schedule: MorningSchedule): string {
  const days = DAY_NAMES.map(
    (name, index) => `<label class="c"><input type="checkbox" name="m_day" value="${index}"${schedule.days.includes(index) ? " checked" : ""}><span>${name}曜日</span></label>`,
  ).join("");
  const state = !schedule.enabled ? "停止中" : schedule.days.length === 7 ? "毎日" : schedule.days.length ? `${schedule.days.map((d) => DAY_NAMES[d]).join("・")}曜` : "曜日が未選択";
  return `<h2>朝のまとめ（睡眠・HRV・Body Batteryなどの数値）</h2>
<p>現在の設定：<strong>${state}</strong>。Garminの数値を送るだけなので、時計やアプリで見られる内容と重なります。不要なら、チェックを外してください。時刻は、朝8時ごろから、睡眠データの同期を待って送ります。</p>
<label class="c"><input type="checkbox" name="m_enabled" value="1"${schedule.enabled ? " checked" : ""}><span>有効にする</span></label>
${days}`;
}

function digestSection(schedule: DigestSchedule): string {
  const hours = Array.from({ length: 24 }, (_, h) => `<option value="${h}"${h === schedule.hour ? " selected" : ""}>${h}時</option>`).join("");
  const minutes = Array.from({ length: 12 }, (_, i) => i * 5).map((m) => `<option value="${m}"${m === schedule.minute ? " selected" : ""}>${String(m).padStart(2, "0")}分</option>`).join("");
  return `<h2>朝の確認（種目の確認・ワークアウトの更新）</h2>
<p>現在の設定：<strong>${schedule.enabled ? `毎朝 ${schedule.hour}:${String(schedule.minute).padStart(2, "0")}` : "停止中"}</strong>。確認したいことがある日だけ、Telegramに1通届きます。答えは、ホームのボタンで行います。</p>
<label class="c"><input type="checkbox" name="g_enabled" value="1"${schedule.enabled ? " checked" : ""}><span>有効にする</span></label>
<label>送る時刻（日本時間）<select name="g_hour">${hours}</select></label>
<label>分<select name="g_minute">${minutes}</select></label>`;
}

function settingsForm(weekly: Schedule, daily: Schedule, morning: MorningSchedule, digest: DigestSchedule, message = ""): Response {
  return page(`<h1>レポートの設定</h1>
${message ? `<p><strong>${escapeHtml(message)}</strong></p>` : ""}
<p style="font-size:14px">どちらか片方だけでも、両方でも使えます。指定した時刻以降の最初の確認（15分ごと）で、その日に1回だけ送ります。日報は、夕方（12時以降）に送ると「その日」、朝に送ると「前日」の筋トレをまとめます。</p>
<form method="post" action="/report/settings">
${scheduleSection("weekly", weekly)}
${scheduleSection("daily", daily)}
${digestSection(digest)}
${morningSection(morning)}
${PASSWORD_BLOCK}
<button type="submit" name="action" value="save">保存する</button>
<button type="submit" name="action" value="daily_everyday">日報を毎日（21時）に設定する</button>
<button type="submit" name="action" value="test">テスト送信（Telegramに1通送る）</button>
</form>
<p style="font-size:14px"><a href="/report/run">実行</a> ・ <a href="/report/goals">目標</a> ・ <a href="/report/log">ジム記録</a> ・ <a href="/report/exercises">種目の設定</a></p>`);
}

function readDigest(form: FormData): DigestSchedule {
  return normalizeDigest({ enabled: form.get("g_enabled") === "1", hour: Number(form.get("g_hour")), minute: Number(form.get("g_minute")) });
}

function readMorning(form: FormData): MorningSchedule {
  return normalizeMorning({ enabled: form.get("m_enabled") === "1", days: form.getAll("m_day").map((d) => Number(d)) });
}

function readSchedule(form: FormData, kind: ReportKind): Schedule {
  const { prefix } = LABELS[kind];
  return normalizeSchedule(
    {
      enabled: form.get(`${prefix}_enabled`) === "1",
      days: form.getAll(`${prefix}_day`).map((d) => Number(d)),
      hour: Number(form.get(`${prefix}_hour`)),
    },
    kind,
  );
}

/**
 * Handles GET/POST /report/settings. Returns null for any other path so the caller can carry on.
 * Viewing is open; saving and the test send need the admin password (with a lock after repeated failures).
 */
export async function handleReportSettings(request: Request, env: ReportEnv, kv: KvLike): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== "/report/settings") return null;
  if (!env.MCP_ADMIN_PASSWORD) return page("<h1>未設定</h1><p>MCP_ADMIN_PASSWORD が、サーバーに見つかりません。</p>", 503);
  const now = new Date();
  // signed in on the app screen: no password box, no password question (a correct password here also signs in for 30 days)
  const signedIn = await sessionValid(request.headers.get("Cookie"), env.MCP_ADMIN_PASSWORD, now);
  const state = { signedIn, passwordAccepted: false };
  const response = await settingsRoutes(request, env, kv, state);
  if (!signedIn && !state.passwordAccepted) return response;
  const headers = new Headers(response.headers);
  let html = await response.text();
  if (signedIn) html = html.split(PASSWORD_BLOCK).join("");
  else headers.append("Set-Cookie", await sessionCookie(env.MCP_ADMIN_PASSWORD, now));
  return new Response(html, { status: response.status, headers });
}

async function settingsRoutes(request: Request, env: ReportEnv, kv: KvLike, state: { signedIn: boolean; passwordAccepted: boolean }): Promise<Response> {
  const weekly = await loadSchedule(kv, "weekly");
  const daily = await loadSchedule(kv, "daily");
  const morning = await loadMorningSchedule(kv);
  const digest = await loadDigestSchedule(kv);
  if (request.method === "GET") return settingsForm(weekly, daily, morning, digest);
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, POST" } });

  const form = await request.formData();
  if (!state.signedIn) {
    const fails = Number((await kv.get(FAIL_KEY)) ?? "0");
    if (fails >= MAX_FAILS) return page("<h1>しばらくお待ちください</h1><p>パスワードの誤りが続いたため、15分間ロックしました。</p>", 429);
    if (!(await sameText(String(form.get("password") ?? ""), env.MCP_ADMIN_PASSWORD!))) {
      await kv.put(FAIL_KEY, String(fails + 1), { expirationTtl: LOCK_SECONDS });
      return settingsForm(weekly, daily, morning, digest, "パスワードが違います。");
    }
    await kv.put(FAIL_KEY, "0", { expirationTtl: 60 });
    state.passwordAccepted = true;
  }

  const action = String(form.get("action") ?? "save");
  const nextWeekly = readSchedule(form, "weekly");
  let nextDaily = readSchedule(form, "daily");
  const nextMorning = readMorning(form);
  const nextDigest = readDigest(form);

  if (action === "test") {
    const result = await sendTelegram(env, `テスト送信です。\n週報：${describeSchedule(nextWeekly)}\n日報：${describeSchedule(nextDaily)}（日本時間）`);
    return settingsForm(weekly, daily, morning, digest, result.ok ? "テストを送りました。Telegramを確認してください。" : result.detail);
  }
  if (action === "daily_everyday") nextDaily = { enabled: true, days: [0, 1, 2, 3, 4, 5, 6], hour: 21 };

  await kv.put(KEYS.weekly.schedule, JSON.stringify(nextWeekly));
  await kv.put(KEYS.daily.schedule, JSON.stringify(nextDaily));
  await kv.put(MORNING_KEY, JSON.stringify(nextMorning));
  await kv.put(DIGEST_KEY, JSON.stringify(nextDigest));
  const empty = [nextWeekly, nextDaily, nextMorning].some((x) => x.enabled && !x.days.length);
  return settingsForm(nextWeekly, nextDaily, nextMorning, nextDigest, empty ? "保存しました。ただし、曜日が1つも選ばれていないレポートは、送られません。" : "保存しました。");
}

// ---- END OF report-settings.ts ----
