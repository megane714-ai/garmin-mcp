/**
 * Backup: the settings and records that exist only in this app's storage, written to one file and read back.
 * Left out: keys (Garmin, Telegram, Gemini, the scale's sign-in), locks, and what is fetched again (the day's condition, texts the AI wrote).
 * Workouts are included (the manual gym log cannot be fetched again).
 */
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
  for (const key of keys) {
    if (!isBackupKey(key)) continue;
    const value = await kv.get(key);
    if (value !== null && value.length <= MAX_VALUE) out[key] = value;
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
// ---- END OF backup.ts ----