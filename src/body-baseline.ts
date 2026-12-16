/**
 * Body composition: the high-accuracy sheet (taken every 1-3 months) is the baseline for everything except weight.
 *
 * The home scale is read every day, but its body fat % is off by a roughly constant amount compared with the high-accuracy measurement.
 * So the home scale gives weight and the day-to-day trend, and its body fat is shifted by the offset seen when both were measured around
 * the same time. Muscle mass and the other values come only from the high-accuracy sheet (with their date).
 */

import type { BodyComp } from "./bodycomp";

export interface HomeReading {
  date: string;
  weightKg: number;
  bodyFatPercent: number | null;
}

export interface KvLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
}

const KEY = "body:home";
const KEEP = 150;
const dayNumber = (d: string): number => Math.floor(new Date(`${d}T00:00:00Z`).getTime() / 86400000);
const round1 = (n: number): number => Math.round(n * 10) / 10;

export async function loadHomeReadings(kv: KvLike): Promise<HomeReading[]> {
  try {
    const parsed = JSON.parse((await kv.get(KEY)) ?? "[]") as HomeReading[];
    return Array.isArray(parsed) ? parsed.filter((r) => r && typeof r.date === "string" && typeof r.weightKg === "number") : [];
  } catch {
    return [];
  }
}

/** One reading a day (the day's average if weighed several times); older ones are dropped. */
export function dailyReadings(weighings: { date: string; weightKg?: unknown; bodyFatPercent?: unknown }[]): HomeReading[] {
  const byDate = new Map<string, { w: number[]; f: number[] }>();
  for (const x of weighings) {
    if (typeof x.weightKg !== "number") continue;
    const e = byDate.get(x.date) ?? { w: [], f: [] };
    e.w.push(x.weightKg);
    if (typeof x.bodyFatPercent === "number" && x.bodyFatPercent > 0) e.f.push(x.bodyFatPercent);
    byDate.set(x.date, e);
  }
  const avg = (v: number[]): number => v.reduce((a, b) => a + b, 0) / v.length;
  return [...byDate.entries()]
    .map(([date, e]) => ({ date, weightKg: Math.round(avg(e.w) * 100) / 100, bodyFatPercent: e.f.length ? Math.round(avg(e.f) * 10) / 10 : null }))
    .sort((a, b) => a.date.localeCompare(b.date));
}

export async function keepHomeReadings(kv: KvLike, fresh: HomeReading[]): Promise<HomeReading[]> {
  const map = new Map((await loadHomeReadings(kv)).map((r) => [r.date, r]));
  for (const r of fresh) map.set(r.date, r);
  const all = [...map.values()].sort((a, b) => a.date.localeCompare(b.date)).slice(-KEEP);
  await kv.put(KEY, JSON.stringify(all), { expirationTtl: 400 * 86400 });
  return all;
}

export interface Calibration {
  /** Date of the high-accuracy measurement it is based on. */
  hqDate: string;
  /** hq body fat − home-scale body fat (percentage points). */
  offsetPoints: number;
  /** How many home-scale readings (within 3 days of the sheet) it rests on. */
  readings: number;
}

/** The offset from the latest high-accuracy record: its body fat minus the home scale's average within 3 days of it. */
export function calibrate(hq: BodyComp[], home: HomeReading[]): Calibration | null {
  const sorted = [...hq].sort((a, b) => b.date.localeCompare(a.date));
  for (const record of sorted) {
    const near = home.filter((r) => r.bodyFatPercent !== null && Math.abs(dayNumber(r.date) - dayNumber(record.date)) <= 3);
    if (!near.length) continue;
    const avg = near.reduce((n, r) => n + (r.bodyFatPercent as number), 0) / near.length;
    return { hqDate: record.date, offsetPoints: round1(record.bodyFatPercent - avg), readings: near.length };
  }
  return null;
}

export interface Baseline {
  date: string;
  weightKg: number;
  /** Body fat shifted to the high-accuracy scale (or the sheet's own value when there is no home reading yet). */
  bodyFatPercent: number | null;
  /** weight − weight × body fat. */
  leanMassKg: number | null;
  /** Taken from the latest sheet. */
  muscleMassKg: number | null;
  hqDate: string | null;
  hqAgeDays: number | null;
  offsetPoints: number | null;
  /** "adjusted" = home reading + offset; "sheet" = only the sheet; "home" = no sheet at all. */
  source: "adjusted" | "sheet" | "home";
  /** The sheet is older than 4 months: the adjustment may have drifted. */
  stale: boolean;
}

export function bodyBaseline(hq: BodyComp[], home: HomeReading[], today: string): Baseline | null {
  const latestHq = [...hq].sort((a, b) => b.date.localeCompare(a.date))[0] ?? null;
  const latestHome = [...home].filter((r) => r.date <= today).sort((a, b) => b.date.localeCompare(a.date))[0] ?? null;
  const calibration = calibrate(hq, home);
  if (!latestHq && !latestHome) return null;
  const ageDays = latestHq ? Math.max(0, dayNumber(today) - dayNumber(latestHq.date)) : null;
  const weight = latestHome?.weightKg ?? latestHq!.weightKg;
  const date = latestHome?.date ?? latestHq!.date;
  let fat: number | null;
  let source: Baseline["source"];
  if (latestHome && latestHome.bodyFatPercent !== null && calibration) {
    fat = round1(latestHome.bodyFatPercent + calibration.offsetPoints);
    source = "adjusted";
  } else if (latestHq) {
    fat = latestHq.bodyFatPercent;
    source = "sheet";
  } else {
    fat = latestHome?.bodyFatPercent ?? null;
    source = "home";
  }
  return {
    date,
    weightKg: weight,
    bodyFatPercent: fat,
    leanMassKg: fat === null ? null : round1(weight * (1 - fat / 100)),
    muscleMassKg: latestHq?.muscleMassKg ?? null,
    hqDate: latestHq?.date ?? null,
    hqAgeDays: ageDays,
    offsetPoints: calibration?.offsetPoints ?? null,
    source,
    stale: ageDays !== null && ageDays > 120,
  };
}

export function describeBaseline(b: Baseline): string {
  const parts: string[] = [];
  if (b.source === "adjusted") parts.push(`体脂肪率は、家庭用の値に、高精度の測定（${b.hqDate}）との差${b.offsetPoints! >= 0 ? "+" : ""}${b.offsetPoints}ポイントを加えた推定値です。`);
  else if (b.source === "sheet") parts.push(`体脂肪率は、高精度の測定（${b.hqDate}）の値です（家庭用との比較ができる日が近くにありません）。`);
  else parts.push("体脂肪率は、家庭用の値です（高精度の測定がまだありません）。傾向を見る参考です。");
  if (b.muscleMassKg !== null) parts.push(`筋肉量は、${b.hqDate}の測定値です。`);
  if (b.stale) parts.push("高精度の測定から4か月以上たっています。そろそろ測り直すと、補正が正確になります。");
  return parts.join("");
}
// ---- END OF body-baseline.ts ----