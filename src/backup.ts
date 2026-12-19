/**
 * Backup: the settings and records that exist only in this app's storage, written to one file and read back.
 * Left out: keys (Garmin, Telegram, Gemini, the scale's sign-in), locks, and what is fetched again (the day's condition, texts the AI wrote).
 * Workouts are included (the manual gym log cannot be fetched again).
 */
import { japanTime } from "./report-settings";
import type { KvLike } from "./weekly-report";

const FIXED = [
  "exercise:settings", "exercise:aliases", "exercise:groups", "group:targets", "group:where",
  "plan:week", "plan:routine", "plan:goals", "plan:hidden", "planupd:ack", "balance:focus",
  "goal:phase", "goal:review", "goal:mid-state", "goal:long-start",
  "coach:place", "coach:proposals", "coach:chat",
  "bodycomp:records", "body:home", "manual:logs",
  "summary:schedule", "digest:schedule", "report:schedule", "report:daily-schedule",
  "workouts:index", "cal:recurring",
];
const LAST_KEY = "backup:last";
const MAX_VALUE = 3_000_000;
const MAX_FILE = 25_000_000;

export const isBackupKey = (key: string): boolean => FIXED.includes(key) || /^workout:[\w.-]{1,80}$/.test(key) || /^cal:\d{4}-(0[1-9]|1[0-2])$/.test(key);

const shiftMonthKey = (ym: string, delta: number): string => {
  const [y, m] = ym.split("-").map(Number) as [number, number];
  const idx = y * 12 + (m - 1) + delta;
  return `${Math.floor(idx / 12)}-${String((idx % 12) + 1).padStart(2, "0")}`;
};

export async function buildBackup(kv: KvLike, today: string): Promise<{ json: string; count: number }> {
  const keys = [...FIXED];
  try {
    for (const e of JSON.parse((await kv.get("workouts:index")) ?? "[]") as { id: string }[]) if (e && typeof e.id === "string") keys.push(`workout:${e.id}`);
  } catch {
    // no workouts yet
  }
  for (let i = -48; i <= 24; i += 1) keys.push(`cal:${shiftMonthKey(today.slice(0, 7), i)}`);
  const out: Record<string, string> = {};
  const wanted = [...new Set(keys)].filter(isBackupKey);
  for (let i = 0; i < wanted.length; i += 40) {
    const part = wanted.slice(i, i + 40);
    const values = await Promise.all(part.map((k) => kv.get(k)));
    part.forEach((k, j) => {
      const v = values[j];
      if (v !== null && v !== undefined && v.length <= MAX_VALUE) out[k] = v;
    });
  }
  await kv.put(LAST_KEY, today);
  return { json: JSON.stringify({ app: "health-app-backup", version: 1, exportedAt: today, keys: out }), count: Object.keys(out).length };
}

export async function lastBackup(kv: KvLike): Promise<string | null> {
  return (await kv.get(LAST_KEY)) || null;
}

export async function restoreBackup(kv: KvLike, text: string): Promise<{ ok: boolean; count: number; message: string }> {
  if (text.length > MAX_FILE) return { ok: false, count: 0, message: "ファイルが大きすぎます。" };
  let parsed: { app?: unknown; version?: unknown; keys?: unknown };
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, count: 0, message: "ファイルを読み取れませんでした。書き出したファイルを選んでください。" };
  }
  if (parsed.app !== "health-app-backup" || parsed.version !== 1 || !parsed.keys || typeof parsed.keys !== "object") return { ok: false, count: 0, message: "このアプリの、バックアップファイルではありません。" };
  const entries = Object.entries(parsed.keys as Record<string, unknown>).filter(([k, v]) => isBackupKey(k) && typeof v === "string" && v.length <= MAX_VALUE);
  for (const [k, v] of entries) await kv.put(k, v as string);
  return { ok: true, count: entries.length, message: `${entries.length}件を復元しました。` };
}
export interface BackupEnv {
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_CHAT_ID?: string;
}
type FileResult = { ok: boolean; result?: unknown; description?: string };

export type TgFileCall = (method: string, fields: Record<string, string>, file: { field: string; name: string; text: string }) => Promise<FileResult>;

/** A call that carries a file (multipart), for the backup. */
export function makeTgFileCall(token: string, fetchImpl: typeof fetch = fetch): TgFileCall {
  return async (method, fields, file) => {
    const form = new FormData();
    for (const [k, v] of Object.entries(fields)) form.append(k, v);
    form.append(file.field, new Blob([file.text], { type: "application/json" }), file.name);
    const response = await fetchImpl(`https://api.telegram.org/bot${token}/${method}`, { method: "POST", body: form, signal: AbortSignal.timeout(30_000) });
    return (await response.json().catch(() => ({ ok: false }))) as FileResult;
  };
}

const BACKUP_MSG_KEY = "tg:backup-msg";
const BACKUP_AUTO_KEY = "backup:auto";

/**
 * Sends the backup file to the person's Telegram chat. The same message is replaced each time (editMessageMedia), so the chat keeps one file;
 * when that cannot be done, a new message is sent.
 */
export async function sendBackupToTelegram(env: BackupEnv, kv: KvLike, now: Date, fileCall?: TgFileCall): Promise<{ ok: boolean; message: string }> {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return { ok: false, message: "Telegramの設定がありません。" };
  const today = japanTime(now).date;
  try {
    const call = fileCall ?? makeTgFileCall(env.TELEGRAM_BOT_TOKEN);
    const { json } = await buildBackup(kv, today);
    const caption = `バックアップ（${today}）　機種変更や、データが消えた時は、アプリの設定→バックアップで、このファイルを選びます。`;
    const file = { name: "health-backup.json", text: json };
    const chat = String(env.TELEGRAM_CHAT_ID);
    const old = await kv.get(BACKUP_MSG_KEY);
    if (old) {
      const edited = await call("editMessageMedia", { chat_id: chat, message_id: old, media: JSON.stringify({ type: "document", media: "attach://file", caption }) }, { field: "file", ...file });
      if (edited.ok) {
        await kv.put(BACKUP_AUTO_KEY, today);
        return { ok: true, message: "Telegramのバックアップを、更新しました。" };
      }
    }
    const sent = await call("sendDocument", { chat_id: chat, caption }, { field: "document", ...file });
    const id = (sent.result as { message_id?: number } | undefined)?.message_id;
    if (!sent.ok || typeof id !== "number") return { ok: false, message: "Telegramに送れませんでした。" };
    await kv.put(BACKUP_MSG_KEY, String(id));
    await kv.put(BACKUP_AUTO_KEY, today);
    return { ok: true, message: "Telegramに、バックアップを送りました。" };
  } catch {
    return { ok: false, message: "Telegramに送れませんでした。" };
  }
}

/** Every 7 days, from 22:00 (after the reports), once a day at most. */
export async function autoBackup(env: BackupEnv, kv: KvLike, now: Date, fileCall?: TgFileCall): Promise<boolean> {
  const jst = japanTime(now);
  if (jst.hour < 22) return false;
  const last = await kv.get(BACKUP_AUTO_KEY);
  if (last && (Date.parse(`${jst.date}T00:00:00Z`) - Date.parse(`${last}T00:00:00Z`)) / 86400000 < 7) return false;
  if ((await kv.get("backup:auto-try")) === jst.date) return false;
  await kv.put("backup:auto-try", jst.date, { expirationTtl: 2 * 86400 });
  return (await sendBackupToTelegram(env, kv, now, fileCall)).ok;
}

export async function lastAutoBackup(kv: KvLike): Promise<string | null> {
  return (await kv.get(BACKUP_AUTO_KEY)) || null;
}

export async function lastBackupAuto_unused(kv: KvLike): Promise<string | null> {
  return (await kv.get(BACKUP_AUTO_KEY)) || null;
}

// ---- END OF backup.ts ----
