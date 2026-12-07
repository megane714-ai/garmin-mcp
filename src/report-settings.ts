/**
 * Weekly training report: when to send it.
 *
 * /report/settings is a small page with a checkbox for each weekday, the hour to send (Japan time),
 * an on/off switch and a "send a test message" button. Changing anything needs the admin password.
 * The schedule is kept in KV; the cron job calls isReportDue() every few minutes and sends the
 * report when it is due, once per day.
 */

const SCHEDULE_KEY = "report:schedule";
const LAST_SENT_KEY = "report:last-sent";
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

export const DEFAULT_SCHEDULE: Schedule = { enabled: true, days: [0], hour: 21 };

// ---------------------------------------------------------------- Schedule

export function normalizeSchedule(value: unknown): Schedule {
  const raw = (value ?? {}) as Partial<Schedule>;
  const days = Array.isArray(raw.days)
    ? [...new Set(raw.days.map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort((a, b) => a - b)
    : DEFAULT_SCHEDULE.days;
  const hour = Number.isInteger(raw.hour) && (raw.hour as number) >= 0 && (raw.hour as number) <= 23 ? (raw.hour as number) : DEFAULT_SCHEDULE.hour;
  return { enabled: raw.enabled === undefined ? DEFAULT_SCHEDULE.enabled : Boolean(raw.enabled), days, hour };
}

export async function loadSchedule(kv: KvLike): Promise<Schedule> {
  const stored = await kv.get(SCHEDULE_KEY);
  if (!stored) return { ...DEFAULT_SCHEDULE };
  try {
    return normalizeSchedule(JSON.parse(stored));
  } catch {
    return { ...DEFAULT_SCHEDULE };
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
export async function isReportDue(kv: KvLike, now = new Date()): Promise<boolean> {
  const schedule = await loadSchedule(kv);
  if (!schedule.enabled || !schedule.days.length) return false;
  const jst = japanTime(now);
  if (!schedule.days.includes(jst.weekday) || jst.hour < schedule.hour) return false;
  return (await kv.get(LAST_SENT_KEY)) !== jst.date;
}

/** Call after a report was sent, so the next cron tick does not send it again. */
export async function markReportSent(kv: KvLike, now = new Date()): Promise<void> {
  await kv.put(LAST_SENT_KEY, japanTime(now).date, { expirationTtl: 3 * 86400 });
}

export function describeSchedule(schedule: Schedule): string {
  if (!schedule.enabled) return "停止中";
  if (!schedule.days.length) return "曜日が未選択";
  return `${schedule.days.map((d) => DAY_NAMES[d]).join("・")}曜 ${schedule.hour}時`;
}

// ---------------------------------------------------------------- Telegram

/** Sends a plain-text Telegram message. Long text is cut at Telegram's 4096-character limit. */
export async function sendTelegram(env: ReportEnv, text: string): Promise<{ ok: boolean; status: number; detail: string }> {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) {
    return { ok: false, status: 0, detail: "TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID が、サーバーに見つかりません。「ランタイム変数とシークレット」に登録されているか確認してください。" };
  }
  try {
    const response = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text: text.slice(0, 4096), disable_web_page_preview: true }),
      signal: AbortSignal.timeout(15_000),
    });
    if (response.ok) return { ok: true, status: response.status, detail: "送信しました。" };
    const hint =
      response.status === 401 ? "トークンが違います。" : response.status === 400 ? "チャットIDが違います。" : response.status === 403 ? "ボットに「開始」を押していません。" : "";
    return { ok: false, status: response.status, detail: `Telegramが拒否しました（HTTP ${response.status}）。${hint}` };
  } catch {
    return { ok: false, status: 0, detail: "Telegramに接続できませんでした。" };
  }
}

// ---------------------------------------------------------------- Page

const escapeHtml = (text: string): string =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

async function sameText(a: string, b: string): Promise<boolean> {
  const hash = async (text: string): Promise<Uint8Array> => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  const [x, y] = await Promise.all([hash(a), hash(b)]);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i]! ^ y[i]!;
  return diff === 0;
}

function page(body: string, status = 200): Response {
  const html = `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Report settings</title>
<style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:0 auto;padding:1rem;line-height:1.6}input[type=password],select,button{font-size:16px;padding:.6rem;width:100%;box-sizing:border-box;margin:.3rem 0}label.c{display:flex;align-items:center;gap:.7rem;padding:.55rem 0;border-bottom:1px solid #ccc}label.c input{width:1.4rem;height:1.4rem}</style></head><body>${body}</body></html>`;
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    },
  });
}

function settingsForm(schedule: Schedule, message = ""): Response {
  const days = DAY_NAMES.map(
    (name, index) => `<label class="c"><input type="checkbox" name="day" value="${index}"${schedule.days.includes(index) ? " checked" : ""}><span>${name}曜日</span></label>`,
  ).join("");
  const hours = Array.from({ length: 24 }, (_, h) => `<option value="${h}"${h === schedule.hour ? " selected" : ""}>${h}時</option>`).join("");
  return page(`<h1>週次レポートの設定</h1>
${message ? `<p><strong>${escapeHtml(message)}</strong></p>` : ""}
<p>現在の設定：<strong>${escapeHtml(describeSchedule(schedule))}</strong>（日本時間）</p>
<form method="post" action="/report/settings">
<h2>送る曜日</h2>
${days}
<h2>送る時刻</h2>
<select name="hour">${hours}</select>
<p style="font-size:14px">この時刻以降の最初の確認（15分ごと）で、その日に1回だけ送ります。</p>
<label class="c"><input type="checkbox" name="enabled" value="1"${schedule.enabled ? " checked" : ""}><span>レポートを有効にする</span></label>
<h2>管理パスワード</h2>
<input type="password" name="password" autocomplete="current-password" required>
<button type="submit" name="action" value="save">保存する</button>
<button type="submit" name="action" value="test">テスト送信（Telegramに1通送る）</button>
</form>`);
}

/**
 * Handles GET/POST /report/settings. Returns null for any other path so the caller can carry on.
 * Viewing is open; saving and the test send need the admin password (with a lock after repeated failures).
 */
export async function handleReportSettings(request: Request, env: ReportEnv, kv: KvLike): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== "/report/settings") return null;
  if (!env.MCP_ADMIN_PASSWORD) return page("<h1>未設定</h1><p>MCP_ADMIN_PASSWORD が、サーバーに見つかりません。</p>", 503);
  const schedule = await loadSchedule(kv);
  if (request.method === "GET") return settingsForm(schedule);
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, POST" } });

  const fails = Number((await kv.get(FAIL_KEY)) ?? "0");
  if (fails >= MAX_FAILS) return page("<h1>しばらくお待ちください</h1><p>パスワードの誤りが続いたため、15分間ロックしました。</p>", 429);

  const form = await request.formData();
  if (!(await sameText(String(form.get("password") ?? ""), env.MCP_ADMIN_PASSWORD))) {
    await kv.put(FAIL_KEY, String(fails + 1), { expirationTtl: LOCK_SECONDS });
    return settingsForm(schedule, "パスワードが違います。");
  }
  await kv.put(FAIL_KEY, "0", { expirationTtl: 60 });

  const action = String(form.get("action") ?? "save");
  const wanted = normalizeSchedule({
    enabled: form.get("enabled") === "1",
    days: form.getAll("day").map((d) => Number(d)),
    hour: Number(form.get("hour")),
  });

  if (action === "test") {
    const result = await sendTelegram(env, `テスト送信です。\n週次レポートの設定：${describeSchedule(wanted)}（日本時間）`);
    return settingsForm(schedule, result.ok ? "テストを送りました。Telegramを確認してください。" : result.detail);
  }

  await kv.put(SCHEDULE_KEY, JSON.stringify(wanted));
  const note = wanted.enabled && !wanted.days.length ? "保存しました。ただし、曜日が1つも選ばれていないため、送られません。" : "保存しました。";
  return settingsForm(wanted, note);
}

// ---- END OF report-settings.ts ----