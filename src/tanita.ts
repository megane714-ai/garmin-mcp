/**
 * Tanita Health Planet: body composition (weight, body fat %, muscle mass ...) from a Tanita scale.
 *
 * Health Planet is Tanita's cloud: the scale's app uploads every weigh-in there, and its OAuth
 * API lets this server read it. Read-only: nothing is changed in the Health Planet account.
 *
 * One-time connection: open /tanita/connect (password-protected with the admin password), approve
 * on healthplanet.jp, paste the code it shows. The tokens are stored AES-GCM encrypted in KV.
 */

const API_BASE = "https://www.healthplanet.jp";
const REDIRECT_URI = "https://www.healthplanet.jp/success.html";
const TOKEN_KEY = "tanita:token";
const LOCK_KEY = "tanita:connect-fails";
const MAX_FAILS = 5;
const LOCK_SECONDS = 900;
const REFRESH_MARGIN_MS = 24 * 3600 * 1000;
const TIMEOUT_MS = 20_000;

/** Health Planet "innerscan" tags. */
const FIELDS: Record<string, string> = {
  "6021": "weightKg",
  "6022": "bodyFatPercent",
  "6023": "muscleMassKg",
  "6024": "muscleScore",
  "6025": "visceralFatLevel2",
  "6026": "visceralFatLevel",
  "6027": "basalMetabolismKcal",
  "6028": "bodyAge",
  "6029": "estimatedBoneMassKg",
};
const TAGS = Object.keys(FIELDS).join(",");

export interface TanitaEnv {
  TANITA_CLIENT_ID?: string;
  TANITA_CLIENT_SECRET?: string;
  MCP_ADMIN_PASSWORD?: string;
}
export interface KvLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
}

export class TanitaError extends Error {
  constructor(
    message: string,
    readonly status = 0,
  ) {
    super(message);
    this.name = "TanitaError";
  }
}

// ---------------------------------------------------------------- Token storage (AES-GCM)

interface StoredToken {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: number;
}

const toB64 = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes));
const fromB64 = (text: string) => {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
};

async function cryptoKey(env: TanitaEnv): Promise<CryptoKey> {
  const secret = env.TANITA_CLIENT_SECRET ?? "";
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`tanita-token:${secret}`));
  return crypto.subtle.importKey("raw", digest, "AES-GCM", false, ["encrypt", "decrypt"]);
}

async function saveToken(kv: KvLike, env: TanitaEnv, token: StoredToken): Promise<void> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = new TextEncoder().encode(JSON.stringify(token));
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await cryptoKey(env), data));
  await kv.put(TOKEN_KEY, `${toB64(iv)}.${toB64(cipher)}`);
}

async function loadToken(kv: KvLike, env: TanitaEnv): Promise<StoredToken | null> {
  const stored = await kv.get(TOKEN_KEY);
  if (!stored) return null;
  const [iv, cipher] = stored.split(".");
  if (!iv || !cipher) return null;
  try {
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromB64(iv) }, await cryptoKey(env), fromB64(cipher));
    return JSON.parse(new TextDecoder().decode(plain)) as StoredToken;
  } catch {
    return null; // wrong key (e.g. the client secret changed): treat as not connected
  }
}

// ---------------------------------------------------------------- OAuth

export function isConfigured(env: TanitaEnv): boolean {
  return Boolean(env.TANITA_CLIENT_ID && env.TANITA_CLIENT_SECRET);
}

export function authorizeUrl(env: TanitaEnv): string {
  const params = new URLSearchParams({
    client_id: env.TANITA_CLIENT_ID ?? "",
    redirect_uri: REDIRECT_URI,
    scope: "innerscan",
    response_type: "code",
  });
  return `${API_BASE}/oauth/auth?${params}`;
}

async function requestToken(env: TanitaEnv, extra: Record<string, string>): Promise<StoredToken> {
  const body = new URLSearchParams({
    client_id: env.TANITA_CLIENT_ID ?? "",
    client_secret: env.TANITA_CLIENT_SECRET ?? "",
    redirect_uri: REDIRECT_URI,
    ...extra,
  });
  const response = await fetch(`${API_BASE}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const text = await response.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // not JSON: handled below
  }
  if (!response.ok || typeof json.access_token !== "string") {
    throw new TanitaError(`Health Planet did not accept the code or token (HTTP ${response.status}).`, response.status);
  }
  const expiresIn = typeof json.expires_in === "number" ? json.expires_in : Number(json.expires_in) || 0;
  return {
    accessToken: json.access_token,
    refreshToken: typeof json.refresh_token === "string" ? json.refresh_token : null,
    expiresAt: Date.now() + expiresIn * 1000,
  };
}

/** Exchanges the one-time code from success.html for tokens and stores them. */
export async function connectWithCode(kv: KvLike, env: TanitaEnv, code: string): Promise<void> {
  const token = await requestToken(env, { code: code.trim(), grant_type: "authorization_code" });
  await saveToken(kv, env, token);
}

async function accessToken(kv: KvLike, env: TanitaEnv): Promise<string> {
  if (!isConfigured(env)) throw new TanitaError("Tanita is not set up: TANITA_CLIENT_ID / TANITA_CLIENT_SECRET are missing.");
  let token = await loadToken(kv, env);
  if (!token) throw new TanitaError("Tanita is not connected yet. Open /tanita/connect on the server and connect it once.");
  if (token.expiresAt - Date.now() < REFRESH_MARGIN_MS) {
    if (!token.refreshToken) {
      throw new TanitaError("The Tanita connection expired. Open /tanita/connect and connect it again.");
    }
    try {
      token = await requestToken(env, { refresh_token: token.refreshToken, grant_type: "refresh_token" });
      await saveToken(kv, env, token);
    } catch (error) {
      if (token.expiresAt > Date.now()) return token.accessToken; // still valid: use it one more time
      throw new TanitaError(
        `The Tanita connection expired and could not be renewed (${error instanceof Error ? error.message : "error"}). Open /tanita/connect and connect it again.`,
      );
    }
  }
  return token.accessToken;
}

// ---------------------------------------------------------------- Data

export interface Weighing {
  /** Local (Japan) time of the measurement, "YYYY-MM-DD HH:MM". */
  measuredAt: string;
  date: string;
  [field: string]: number | string | null;
}

const pad = (n: number): string => String(n).padStart(2, "0");

/** Date -> "yyyyMMddHHmmss" in Japan time, as the API expects. */
function apiStamp(date: Date, endOfDay: boolean): string {
  const jst = new Date(date.getTime() + 9 * 3600 * 1000);
  const day = `${jst.getUTCFullYear()}${pad(jst.getUTCMonth() + 1)}${pad(jst.getUTCDate())}`;
  return day + (endOfDay ? "235959" : "000000");
}

/** Groups the API's one-row-per-value data into one entry per weigh-in. */
export function groupWeighings(json: unknown): Weighing[] {
  const rows = (json as { data?: { date: string; keydata: string; tag: string }[] } | null)?.data ?? [];
  const byTime = new Map<string, Weighing>();
  for (const row of rows) {
    const field = FIELDS[row.tag];
    if (!field || !/^\d{12}$/.test(row.date)) continue;
    let entry = byTime.get(row.date);
    if (!entry) {
      const d = row.date;
      entry = { measuredAt: `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)} ${d.slice(8, 10)}:${d.slice(10, 12)}`, date: `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}` };
      byTime.set(row.date, entry);
    }
    const value = Number.parseFloat(row.keydata);
    entry[field] = Number.isFinite(value) ? value : null;
  }
  return [...byTime.values()].sort((a, b) => a.measuredAt.localeCompare(b.measuredAt));
}

/** Weigh-ins between two dates (inclusive), oldest first. The API allows up to about 3 months per request. */
export async function fetchWeighings(kv: KvLike, env: TanitaEnv, from: Date, to: Date): Promise<Weighing[]> {
  const token = await accessToken(kv, env);
  const params = new URLSearchParams({
    access_token: token,
    date: "1", // by measurement time
    from: apiStamp(from, false),
    to: apiStamp(to, true),
    tag: TAGS,
  });
  const response = await fetch(`${API_BASE}/status/innerscan.json?${params}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!response.ok) {
    throw new TanitaError(
      response.status === 401 ? "Health Planet rejected the token. Open /tanita/connect and connect it again." : `Health Planet answered HTTP ${response.status}.`,
      response.status,
    );
  }
  let json: unknown;
  try {
    json = JSON.parse(await response.text());
  } catch {
    throw new TanitaError("Health Planet returned data that could not be read.");
  }
  return groupWeighings(json);
}

const round = (value: number, digits = 1): number => Math.round(value * 10 ** digits) / 10 ** digits;

function average(values: number[]): number | null {
  return values.length ? round(values.reduce((a, b) => a + b, 0) / values.length, 2) : null;
}

/** One entry per day (the last weigh-in of that day), plus the latest values and changes. */
export function summarizeWeighings(weighings: Weighing[]): Record<string, unknown> {
  const perDay = new Map<string, Weighing>();
  for (const entry of weighings) perDay.set(entry.date, entry); // sorted, so the last one of a day wins
  const days = [...perDay.values()];
  if (!days.length) return { message: "No weigh-ins found in this period.", days: [] };

  const latest = days[days.length - 1]!;
  const series = (field: string): number[] => days.map((d) => d[field]).filter((v): v is number => typeof v === "number");
  const lastDate = new Date(`${latest.date}T00:00:00Z`).getTime();
  const within = (dayCount: number): Weighing[] => days.filter((d) => lastDate - new Date(`${d.date}T00:00:00Z`).getTime() < dayCount * 86400000);
  const change = (field: string, dayCount: number): number | null => {
    const recent = within(dayCount).map((d) => d[field]).filter((v): v is number => typeof v === "number");
    return recent.length >= 2 ? round(recent[recent.length - 1]! - recent[0]!, 2) : null;
  };

  return {
    weighInDays: days.length,
    latest,
    averages: {
      weightKg: average(series("weightKg")),
      bodyFatPercent: average(series("bodyFatPercent")),
      muscleMassKg: average(series("muscleMassKg")),
    },
    change: {
      last7DaysWeightKg: change("weightKg", 7),
      last7DaysBodyFatPercent: change("bodyFatPercent", 7),
      last7DaysMuscleMassKg: change("muscleMassKg", 7),
      wholePeriodWeightKg: change("weightKg", 100000),
      wholePeriodMuscleMassKg: change("muscleMassKg", 100000),
    },
    days,
  };
}

/** Convenience for the weekly report and the tool: summary of the last `dayCount` days. */
export async function recentBodyComposition(kv: KvLike, env: TanitaEnv, dayCount: number, now = new Date()): Promise<Record<string, unknown>> {
  const from = new Date(now.getTime() - (dayCount - 1) * 86400000);
  return summarizeWeighings(await fetchWeighings(kv, env, from, now));
}

// ---------------------------------------------------------------- Connect page (/tanita/connect)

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
  const html = `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Tanita connect</title>
<style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:0 auto;padding:1rem;line-height:1.6}input,button{font-size:16px;padding:.6rem;width:100%;box-sizing:border-box;margin:.3rem 0}a.b{display:block;padding:.7rem;border:1px solid #888;border-radius:6px;text-align:center}</style></head><body>${body}</body></html>`;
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

function connectForm(env: TanitaEnv, message = ""): Response {
  return page(`<h1>タニタ（ヘルスプラネット）に接続</h1>
${message ? `<p><strong>${escapeHtml(message)}</strong></p>` : ""}
<h2>はじめて接続する</h2>
<p>1. 下のボタンでヘルスプラネットを開き、ログインして許可します。表示される<strong>コード</strong>をコピーします。</p>
<a class="b" href="${escapeHtml(authorizeUrl(env))}" target="_blank" rel="noopener noreferrer">ヘルスプラネットで許可する</a>
<p>2. このページに戻り、コードと管理パスワードを入力します。</p>
<h2>接続済みか確認する</h2>
<p>コードを空にして、管理パスワードだけ入力すると、直近14日の測定値を表示します。</p>
<form method="post" action="/tanita/connect">
<label>コード（確認だけなら空）<input name="code" autocomplete="off"></label>
<label>管理パスワード<input name="password" type="password" autocomplete="current-password" required></label>
<button type="submit">送信</button>
</form>`);
}

const COLUMNS: [string, string][] = [
  ["weightKg", "体重kg(6021)"],
  ["bodyFatPercent", "体脂肪%(6022)"],
  ["muscleMassKg", "筋肉量kg(6023・仮)"],
  ["muscleScore", "筋質点数(6024・仮)"],
  ["visceralFatLevel2", "内臓脂肪(6025・仮)"],
  ["visceralFatLevel", "内臓脂肪(6026・仮)"],
  ["basalMetabolismKcal", "基礎代謝(6027・仮)"],
  ["bodyAge", "体内年齢(6028・仮)"],
  ["estimatedBoneMassKg", "推定骨量kg(6029・仮)"],
];

/** The last 14 days of weigh-ins as an HTML table, newest first (to compare with the Tanita app). */
async function recentTable(kv: KvLike, env: TanitaEnv, now = new Date()): Promise<string> {
  const weighings = await fetchWeighings(kv, env, new Date(now.getTime() - 13 * 86400000), now);
  if (!weighings.length) return "<p>直近14日に、測定データがありません。</p>";
  const head = `<tr><th>日時</th>${COLUMNS.map(([, label]) => `<th>${escapeHtml(label)}</th>`).join("")}</tr>`;
  const rows = [...weighings]
    .reverse()
    .slice(0, 30)
    .map((w) => `<tr><td>${escapeHtml(w.measuredAt)}</td>${COLUMNS.map(([field]) => `<td>${typeof w[field] === "number" ? String(w[field]) : "-"}</td>`).join("")}</tr>`)
    .join("");
  return `<div style="overflow-x:auto"><table border="1" cellpadding="4" style="border-collapse:collapse;font-size:13px;white-space:nowrap">${head}${rows}</table></div>
<p style="font-size:13px">アプリの表示と見比べて、項目名が合っているか確認してください。</p>`;
}

/**
 * Handles GET/POST /tanita/connect. Returns null for any other path so the caller can carry on.
 * Protected by the admin password, with a lock after repeated wrong passwords.
 */
export async function handleTanitaConnect(request: Request, env: TanitaEnv, kv: KvLike): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== "/tanita/connect") return null;
  if (!isConfigured(env) || !env.MCP_ADMIN_PASSWORD) {
    const seen = Object.keys(env as unknown as Record<string, unknown>).filter((k) => /tanita|telegram|mcp_admin/i.test(k));
    const flag = (value: unknown): string => (value ? "あり" : "なし");
    return page(`<h1>未設定</h1><p>TANITA_CLIENT_ID: ${flag(env.TANITA_CLIENT_ID)}<br>TANITA_CLIENT_SECRET: ${flag(env.TANITA_CLIENT_SECRET)}<br>MCP_ADMIN_PASSWORD: ${flag(env.MCP_ADMIN_PASSWORD)}</p><p>サーバーに見えている関連名: ${escapeHtml(seen.join(", ") || "なし")}</p>`, 503);
  }
  if (request.method === "GET") return connectForm(env);
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, POST" } });

  const fails = Number((await kv.get(LOCK_KEY)) ?? "0");
  if (fails >= MAX_FAILS) return page("<h1>しばらくお待ちください</h1><p>パスワードの誤りが続いたため、15分間ロックしました。</p>", 429);

  const form = await request.formData();
  const password = String(form.get("password") ?? "");
  const code = String(form.get("code") ?? "").trim();
  if (!(await sameText(password, env.MCP_ADMIN_PASSWORD))) {
    await kv.put(LOCK_KEY, String(fails + 1), { expirationTtl: LOCK_SECONDS });
    return connectForm(env, "パスワードが違います。");
  }
  if (code.length > 200) return connectForm(env, "コードが長すぎます。");
  let heading = "接続できました";
  if (code) {
    try {
      await connectWithCode(kv, env, code);
    } catch (error) {
      return connectForm(env, error instanceof Error ? error.message : "接続に失敗しました。");
    }
  } else {
    heading = "接続を確認しました";
  }
  await kv.put(LOCK_KEY, "0", { expirationTtl: 60 });
  try {
    return page(`<h1>${heading}</h1><h2>直近14日の測定値</h2>${await recentTable(kv, env)}`);
  } catch (error) {
    return connectForm(env, error instanceof Error ? error.message : "データを読めませんでした。");
  }
}

// ---- END OF tanita.ts ----