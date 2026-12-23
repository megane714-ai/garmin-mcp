/**
 * The calendar: the person's plans by date (not only by weekday).
 *
 * Stored per month in KV (`cal:YYYY-MM`), and only for days that differ from the usual week:
 *   busy  the time slots with something planned (work, a drinking party ...); missing = follow the usual week
 *   gym   a day the person may go to the gym
 *   items free memos (up to 5 a day), each with an optional time range
 * The planner reads the week through `weekFromCalendar`, so the calendar, the usual week and the Telegram buttons stay one source of truth.
 */
import { cleanBusy, loadRoutine, savePlanWeek, shiftDate, SLOT_LABEL, SLOTS, type BusyMap, type PlanWeek, type Slot } from "./weekly-report";
import type { KvLike } from "./weekly-report";

export const MAX_ITEMS_PER_DAY = 5;
const GYM_WORDS = /体育館|ジム/;

export interface CalItem {
  /** "HH:MM" or "" */
  from: string;
  to: string;
  text: string;
}

export interface CalDay {
  busy?: Slot[];
  gym?: boolean;
  items?: CalItem[];
}

export type CalMonth = Record<string, CalDay>;

const monthKey = (ym: string): string => `cal:${ym}`;
const isMonth = (v: unknown): v is string => typeof v === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(v);
export const isDate = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`));
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const weekdayOfDate = (date: string): number => new Date(`${date}T00:00:00Z`).getUTCDay();

export function shiftMonth(ym: string, delta: number): string {
  const [y, m] = ym.split("-").map(Number) as [number, number];
  const idx = y * 12 + (m - 1) + delta;
  return `${Math.floor(idx / 12)}-${String((idx % 12) + 1).padStart(2, "0")}`;
}

export function daysInMonth(ym: string): number {
  const [y, m] = ym.split("-").map(Number) as [number, number];
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

function cleanItems(value: unknown): CalItem[] {
  if (!Array.isArray(value)) return [];
  const out: CalItem[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== "object") continue;
    const r = raw as Record<string, unknown>;
    const text = typeof r.text === "string" ? r.text.trim().slice(0, 40) : "";
    if (!text) continue;
    const from = typeof r.from === "string" && TIME.test(r.from) ? r.from : "";
    const to = typeof r.to === "string" && TIME.test(r.to) ? r.to : "";
    out.push({ from, to, text });
    if (out.length >= MAX_ITEMS_PER_DAY) break;
  }
  return out;
}

export function cleanMonth(value: unknown): CalMonth {
  const out: CalMonth = {};
  if (!value || typeof value !== "object") return out;
  for (const [date, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!isDate(date) || !raw || typeof raw !== "object") continue;
    const r = raw as Record<string, unknown>;
    const day: CalDay = {};
    if (Array.isArray(r.busy)) day.busy = SLOTS.filter((s) => (r.busy as unknown[]).includes(s));
    if (r.gym === true) day.gym = true;
    const items = cleanItems(r.items);
    if (items.length) day.items = items;
    if (day.busy !== undefined || day.gym || day.items) out[date] = day;
  }
  return out;
}

export async function loadMonth(kv: KvLike, ym: string): Promise<CalMonth> {
  if (!isMonth(ym)) return {};
  try {
    return cleanMonth(JSON.parse((await kv.get(monthKey(ym))) ?? "{}"));
  } catch {
    return {};
  }
}

export async function saveMonth(kv: KvLike, ym: string, month: CalMonth): Promise<void> {
  if (!isMonth(ym)) return;
  await kv.put(monthKey(ym), JSON.stringify(cleanMonth(month)));
}

/** The slots a time range touches: morning before 12:00, afternoon 12:00-17:00, evening from 17:00. */
export function slotsOfRange(from: string, to: string): Slot[] {
  if (!TIME.test(from)) return [];
  const start = Number(from.slice(0, 2)) * 60 + Number(from.slice(3));
  const end = TIME.test(to) ? Math.max(start + 1, Number(to.slice(0, 2)) * 60 + Number(to.slice(3))) : start + 1;
  const out: Slot[] = [];
  if (start < 720) out.push("am");
  if (start < 1020 && end > 720) out.push("pm");
  if (end > 1020) out.push("eve");
  return out;
}

/** A weekly memo ("every Wednesday 19:00-20:00 ..."). `skip` lists the dates it is left out. */
export interface Recurring {
  id: string;
  weekday: number;
  from: string;
  to: string;
  text: string;
  skip: string[];
}

const REC_KEY = "cal:recurring";
export const MAX_RECURRING = 12;

export function cleanRecurring(value: unknown): Recurring[] {
  if (!Array.isArray(value)) return [];
  const out: Recurring[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== "object") continue;
    const r = raw as Record<string, unknown>;
    const text = typeof r.text === "string" ? r.text.trim().slice(0, 40) : "";
    const weekday = Number(r.weekday);
    if (!text || !Number.isInteger(weekday) || weekday < 0 || weekday > 6) continue;
    const from = typeof r.from === "string" && TIME.test(r.from) ? r.from : "";
    let to = typeof r.to === "string" && TIME.test(r.to) ? r.to : "";
    if (!from || to <= from) to = "";
    const id = typeof r.id === "string" && /^[\w-]{1,20}$/.test(r.id) ? r.id : `r${out.length}${Math.abs(text.length * 7919) % 1000}`;
    const skip = Array.isArray(r.skip) ? (r.skip as unknown[]).filter(isDate).slice(-60) : [];
    out.push({ id, weekday, from, to, text, skip });
    if (out.length >= MAX_RECURRING) break;
  }
  return out;
}

export async function loadRecurring(kv: KvLike): Promise<Recurring[]> {
  try {
    return cleanRecurring(JSON.parse((await kv.get(REC_KEY)) ?? "[]"));
  } catch {
    return [];
  }
}

export async function saveRecurring(kv: KvLike, list: Recurring[]): Promise<void> {
  await kv.put(REC_KEY, JSON.stringify(cleanRecurring(list)));
}

/** The weekly memos that fall on a date (left-out dates removed). */
export function recurringOn(list: Recurring[], date: string): Recurring[] {
  const wd = weekdayOfDate(date);
  return list.filter((r) => r.weekday === wd && !r.skip.includes(date));
}

export interface DayView {
  date: string;
  /** Slots with something planned: the day's own choice (or the usual week), plus the slots of weekly memos with a time. */
  busy: Slot[];
  gym: boolean;
  items: CalItem[];
  /** Weekly memos of that day. */
  recurring: Recurring[];
  /** True when the day has its own entry (not just the usual week). */
  own: boolean;
}

/** What a day looks like: its own entry, or the usual week for that weekday, plus the weekly memos. */
export function dayView(month: CalMonth, routine: BusyMap, date: string, recurring: Recurring[] = []): DayView {
  const e = month[date];
  const rec = recurringOn(recurring, date);
  const base = e?.busy ?? routine[String(weekdayOfDate(date))] ?? [];
  const extra = rec.flatMap((r) => slotsOfRange(r.from, r.to));
  return {
    date,
    busy: extra.length ? SLOTS.filter((s) => base.includes(s) || extra.includes(s)) : base,
    gym: e?.gym === true,
    items: e?.items ?? [],
    recurring: rec,
    own: !!e,
  };
}

/** Loads the months a span of dates touches. */
export async function loadMonthsFor(kv: KvLike, dates: string[]): Promise<Record<string, CalMonth>> {
  const out: Record<string, CalMonth> = {};
  for (const ym of new Set(dates.map((d) => d.slice(0, 7)))) out[ym] = await loadMonth(kv, ym);
  return out;
}

/**
 * The week starting at `weekStart` (a Sunday) as the planner wants it, or null when the calendar has nothing of its own for those 7 days.
 * Busy slots are by weekday, so a day's own entry stands for its weekday in that week.
 */
export async function weekFromCalendar(kv: KvLike, weekStart: string, routine?: BusyMap): Promise<PlanWeek | null> {
  const dates = Array.from({ length: 7 }, (_, i) => shiftDate(weekStart, i));
  const months = await loadMonthsFor(kv, dates);
  const recurring = await loadRecurring(kv);
  const timed = recurring.some((r) => slotsOfRange(r.from, r.to).length > 0);
  if (!timed && !dates.some((d) => months[d.slice(0, 7)]?.[d] !== undefined)) return null;
  const base = routine ?? (await loadRoutine(kv));
  const busy: Record<string, Slot[]> = {};
  const gymDays: number[] = [];
  for (const date of dates) {
    const v = dayView(months[date.slice(0, 7)] ?? {}, base, date, recurring);
    const wd = weekdayOfDate(date);
    busy[String(wd)] = v.busy;
    if (v.gym || v.items.some((it) => GYM_WORDS.test(it.text))) gymDays.push(wd); // a memo such as "体育館" counts as a gym day
  }
  return { weekStart, busy: cleanBusy(busy), gymDays };
}

/** Writes a week (from the Telegram buttons or the old form) into the calendar so that every screen agrees. Memos are kept. */
export async function writeWeekToCalendar(kv: KvLike, plan: PlanWeek): Promise<void> {
  const dates = Array.from({ length: 7 }, (_, i) => shiftDate(plan.weekStart, i));
  const months = await loadMonthsFor(kv, dates);
  const busy = cleanBusy(plan.busy);
  for (const date of dates) {
    const month = months[date.slice(0, 7)]!;
    const wd = weekdayOfDate(date);
    month[date] = { ...(month[date] ?? {}), busy: busy[String(wd)] ?? [], gym: plan.gymDays.includes(wd) ? true : undefined };
    if (month[date]!.gym === undefined) delete month[date]!.gym;
  }
  for (const [ym, month] of Object.entries(months)) await saveMonth(kv, ym, month);
}

/** Saves a week in both places (the old single-week record is kept as a fallback). */
export async function savePlanWeekEverywhere(kv: KvLike, plan: PlanWeek): Promise<void> {
  await savePlanWeek(kv, plan);
  await writeWeekToCalendar(kv, plan);
}

/** The week the planner should use for `weekStart`: the calendar's, else the old record when it is for that week. */
export async function effectiveWeek(kv: KvLike, weekStart: string, fallback: PlanWeek | null): Promise<PlanWeek | null> {
  const fromCalendar = await weekFromCalendar(kv, weekStart);
  if (fromCalendar) return fromCalendar;
  return fallback && fallback.weekStart === weekStart ? fallback : null;
}

/** A day in one line: "午前・午後 ／ ジム候補 ／ 18:30 夕食会". */
export function describeDay(v: DayView): string {
  const parts: string[] = [v.busy.length ? v.busy.map((s) => SLOT_LABEL[s]).join("・") : "予定なし"];
  if (v.gym) parts.push("ジム候補");
  for (const it of v.items) parts.push(`${it.from ? `${it.from} ` : ""}${it.text}`);
  for (const r of v.recurring) parts.push(`${r.from ? `${r.from} ` : ""}${r.text}（毎週）`);
  return parts.join(" ／ ");
}

export interface WeekDigestDay {
  date: string;
  weekday: number;
  text: string;
  /** False when the day only has the usual week (nothing was entered for it). */
  confirmed: boolean;
}

/** The seven days from `weekStart`, for the "check next week's plans" card and message. */
export function weekDigestOf(weekStart: string, months: Record<string, CalMonth>, routine: BusyMap, recurring: Recurring[]): WeekDigestDay[] {
  return Array.from({ length: 7 }, (_, i) => {
    const date = shiftDate(weekStart, i);
    const v = dayView(months[date.slice(0, 7)] ?? {}, routine, date, recurring);
    return { date, weekday: weekdayOfDate(date), text: describeDay(v), confirmed: v.own || v.items.length > 0 || v.recurring.length > 0 };
  });
}

export async function weekDigest(kv: KvLike, weekStart: string): Promise<WeekDigestDay[]> {
  const dates = Array.from({ length: 7 }, (_, i) => shiftDate(weekStart, i));
  return weekDigestOf(weekStart, await loadMonthsFor(kv, dates), await loadRoutine(kv), await loadRecurring(kv));
}

// ---- END OF calendar.ts ----
