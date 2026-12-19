/**
 * The 記録・予定 tab: a month calendar (workouts done fill the days, plans are marked) with the chosen day's plans and workouts below,
 * and the input screen (per day: 午前 / 午後 / 夕方以降 / ジム候補, and up to 5 memos with a time range).
 */
import { escapeHtml } from "./app-frame";
import { dayView, daysInMonth, type DayView, isDate, loadMonth, MAX_ITEMS_PER_DAY, saveMonth, shiftMonth, slotsOfRange, type CalDay, type CalItem, type CalMonth } from "./calendar";
import { loadRoutine, SLOT_LABEL, SLOTS, type BusyMap, type KvLike, type Slot } from "./weekly-report";

export interface CalView {
  ym: string;
  /** The chosen day, or null. */
  date: string | null;
  view: "cal" | "input";
  month: CalMonth;
  routine: BusyMap;
  msg: string;
}

const WD = ["日", "月", "火", "水", "木", "金", "土"];
const dow = (date: string): number => new Date(`${date}T00:00:00Z`).getUTCDay();
const ymLabel = (ym: string): string => `${ym.slice(0, 4)}年${Number(ym.slice(5))}月`;
const href = (view: string, ym: string, date?: string | null): string => `/report/home?tab=log&view=${view}&month=${ym}${date ? `&date=${date}` : ""}`;

export async function loadCalView(kv: KvLike, query: URLSearchParams, today: string): Promise<CalView> {
  const view = query.get("view") === "input" ? "input" : "cal";
  const dateQ = query.get("date");
  const date = isDate(dateQ) ? dateQ : null;
  const y = Number(query.get("y"));
  const m = Number(query.get("m"));
  const picked = Number.isInteger(y) && y >= 2000 && y <= 2100 && Number.isInteger(m) && m >= 1 && m <= 12 ? `${y}-${String(m).padStart(2, "0")}` : null;
  const monthQ = query.get("month");
  const ym = picked ?? (monthQ && /^\d{4}-(0[1-9]|1[0-2])$/.test(monthQ) ? monthQ : (date ?? today).slice(0, 7));
  const selected = date && date.startsWith(ym) ? date : ym === today.slice(0, 7) ? today : null;
  return { ym, date: selected, view, month: await loadMonth(kv, ym), routine: await loadRoutine(kv), msg: (query.get("msg") ?? "").slice(0, 120) };
}

export interface CalContext {
  today: string;
  /** Workout names done, by date. */
  done: Map<string, string[]>;
  /** HTML of the workouts of a day, and the rough plan for it (may be empty). */
  detail: (date: string) => string;
  planned: (date: string) => string;
}

function nav(cv: CalView, view: "cal" | "input"): string {
  const years = Array.from({ length: 6 }, (_, i) => Number(cv.ym.slice(0, 4)) - 3 + i);
  const jump = `<details class="jump"><summary>${ymLabel(cv.ym)}<span>▾</span></summary><form method="get" action="/report/home"><input type="hidden" name="tab" value="log"><input type="hidden" name="view" value="${view}"><select name="y" aria-label="年">${years.map((v) => `<option value="${v}"${String(v) === cv.ym.slice(0, 4) ? " selected" : ""}>${v}年</option>`).join("")}</select><select name="m" aria-label="月">${Array.from({ length: 12 }, (_, i) => `<option value="${i + 1}"${i + 1 === Number(cv.ym.slice(5)) ? " selected" : ""}>${i + 1}月</option>`).join("")}</select><button type="submit">移動</button></form></details>`;
  return `<div class="mnav"><a href="${href(view, shiftMonth(cv.ym, -1))}" aria-label="前の月">‹</a>${jump}<a href="${href(view, shiftMonth(cv.ym, 1))}" aria-label="次の月">›</a></div>`;
}

function seg(cv: CalView): string {
  return `<div class="seg"><a class="${cv.view === "cal" ? "on" : ""}" href="${href("cal", cv.ym, cv.date)}">記録・カレンダー</a><a class="${cv.view === "input" ? "on" : ""}" href="${href("input", cv.ym)}">予定入力</a></div>`;
}

/** "胸・三頭筋" -> "胸三": a workout name short enough for a calendar cell. */
const cellName = (name: string): string => name.replace(/三頭筋/g, "三").replace(/二頭筋/g, "二").replace(/背中/g, "背").replace(/[・、\s]/g, "").slice(0, 4);

const pill = (slot: Slot | "gym", on: boolean): string => `<span class="pl${on ? " on" : ""}">${slot === "gym" ? "ジム候補" : SLOT_LABEL[slot]}</span>`;

function itemLine(it: CalItem): string {
  const time = it.from ? `${it.from}${it.to ? `〜${it.to}` : "〜"}　` : "";
  return `<div class="sub" style="color:var(--ink)">${escapeHtml(time)}${escapeHtml(it.text)}</div>`;
}

/** A day's plans as a card: time slots, gym candidate, memos, and the rough training plan. */
export function planCard(v: DayView, planned: string, link: string, extra = ""): string {
  return `<div class="card"><div class="top" style="display:flex;justify-content:space-between;align-items:center"><b>予定</b>${link}</div><div class="chips">${SLOTS.map((s) => pill(s, v.busy.includes(s))).join("")}${pill("gym", v.gym)}</div>${v.items.length ? `<div style="margin-top:8px">${v.items.map(itemLine).join("")}</div>` : ""}${planned ? `<div class="sub" style="margin-top:8px">トレーニングの目安：${escapeHtml(planned)}</div>` : ""}${extra}</div>`;
}

export function calendarHtml(cv: CalView, ctx: CalContext): string {
  const total = daysInMonth(cv.ym);
  const first = `${cv.ym}-01`;
  const lead = dow(first); // Sunday first
  const cells: string[] = Array.from({ length: lead }, () => `<span class="cd off"></span>`);
  let trained = 0;
  for (let n = 1; n <= total; n += 1) {
    const date = `${cv.ym}-${String(n).padStart(2, "0")}`;
    const names = ctx.done.get(date) ?? [];
    const v = dayView(cv.month, cv.routine, date);
    if (names.length) trained += 1;
    const cls = ["cd", names.length ? "done" : "", date === cv.date ? "sel" : "", date === ctx.today ? "today" : ""].filter(Boolean).join(" ");
    const lines = [
      names.length ? `<i class="w">${escapeHtml(cellName(names[0]!))}${names.length > 1 ? "+" : ""}</i>` : "",
      v.gym ? `<i class="g">ジム</i>` : "",
      v.items.length ? `<i class="e">${escapeHtml(v.items[0]!.text.slice(0, 4))}${v.items.length > 1 ? "+" : ""}</i>` : "",
    ].join("");
    cells.push(`<a class="${cls}" href="${href("cal", cv.ym, date)}"><b>${n}</b>${lines}</a>`);
  }
  const head = ["日", "月", "火", "水", "木", "金", "土"].map((w) => `<span class="dw">${w}</span>`).join("");
  const grid = `<div class="cal">${head}${cells.join("")}</div>`;
  const summary = `<div class="sub" style="margin:6px 2px">${Number(cv.ym.slice(5))}月は、${trained}日トレーニングしました。<span class="lg"><i class="w">緑</i>実施 <i class="g">ジム</i>候補 <i class="e">青</i>予定</span></div>`;
  let detail = `<div class="card sub">日付をタップすると、その日の予定と記録が表示されます。</div>`;
  if (cv.date) {
    const v = dayView(cv.month, cv.routine, cv.date);
    const plan = planCard(v, ctx.planned(cv.date), `<a class="sub" style="color:var(--accent)" href="${href("input", cv.ym)}#d-${cv.date.slice(8)}">月で入力 ›</a>`, dayEditForm(cv, cv.date));
    const work = ctx.detail(cv.date);
    detail = `<h2>${Number(cv.date.slice(5, 7))}月${Number(cv.date.slice(8))}日（${WD[dow(cv.date)]}）</h2>${plan}${work || `<div class="card sub">この日のワークアウトの記録はありません。</div>`}`;
  }
  return `${seg(cv)}${nav(cv, "cal")}${grid}${summary}${detail}`;
}

const tg = (name: string, label: string, on: boolean): string => `<label class="tg"><input type="checkbox" name="${name}" value="1"${on ? " checked" : ""}><span>${label}</span></label>`;

/** The editable part of one day: the four toggles, the memos (each with a delete button), and a place to add more. */
function dayEditor(cv: CalView, date: string): string {
  const dd = date.slice(8);
  const v = dayView(cv.month, cv.routine, date);
  const blanks = Math.min(2, MAX_ITEMS_PER_DAY - v.items.length);
  const rows = v.items.map((it, k) => itemRow(dd, k, it, true)).join("");
  const add = blanks > 0 ? `<details class="mini add"><summary>＋ 予定を追加</summary>${Array.from({ length: blanks }, (_, i) => itemRow(dd, v.items.length + i, { from: "", to: "", text: "" }, false)).join("")}</details>` : "";
  return `<div class="pls">${SLOTS.map((s) => tg(`b_${dd}_${s}`, SLOT_LABEL[s], v.busy.includes(s))).join("")}${tg(`g_${dd}`, "ジム候補", v.gym)}</div>${rows}${add}`;
}

export function inputHtml(cv: CalView, ctx: { today: string }): string {
  const total = daysInMonth(cv.ym);
  const days: string[] = [];
  for (let n = 1; n <= total; n += 1) {
    const dd = String(n).padStart(2, "0");
    const date = `${cv.ym}-${dd}`;
    const w = dow(date);
    days.push(
      `<div class="dayin${date === ctx.today ? " today" : ""}" id="d-${dd}"><div class="dh"><b>${n}</b><span class="${w === 0 ? "dn-t" : w === 6 ? "up-t" : "sub"}">（${WD[w]}）</span>${date === ctx.today ? `<span class="chip up">今日</span>` : ""}</div>${dayEditor(cv, date)}</div>`,
    );
  }
  return `${seg(cv)}${nav(cv, "input")}${cv.msg ? `<div class="card"><b>${escapeHtml(cv.msg)}</b></div>` : ""}${cv.ym === ctx.today.slice(0, 7) ? `<a class="sub" style="color:var(--accent);display:block;margin:4px 2px" href="#d-${ctx.today.slice(8)}">今日の日付へ ↓</a>` : ""}<div class="sub" style="margin:4px 2px 8px">チェックは、予定がある時間帯です（初期値は、基本の予定）。トレーニングは、チェックのない時間帯に組まれます。時刻を入れた予定は、その時間帯のチェックも自動で入ります。予定の「削除」を押すと、その予定が消えます（ほかの変更も、同時に保存されます）。月を移動する前に、保存してください。</div>
<form method="post" action="/report/home"><button type="submit" class="hid" tabindex="-1" aria-hidden="true">保存</button><input type="hidden" name="action" value="cal-save"><input type="hidden" name="month" value="${cv.ym}">${days.join("")}<div class="savebar"><button type="submit">${Number(cv.ym.slice(5))}月の予定を保存する</button></div></form>`;
}

/** Edit one day right under the calendar (change, add, delete) without leaving the page. */
function dayEditForm(cv: CalView, date: string): string {
  return `<details class="mini"><summary>この日の予定を、編集・追加・削除する</summary><form method="post" action="/report/home"><div class="dayin"><button type="submit" class="hid" tabindex="-1" aria-hidden="true">保存</button><input type="hidden" name="action" value="cal-save-day"><input type="hidden" name="date" value="${date}">${dayEditor(cv, date)}<div class="savebar" style="position:static;padding:8px 0 0"><button type="submit">この日を保存する</button></div></div></form></details>`;
}

/** A time as a button that opens the wheel; the value lives in two hidden fields (hour, minute), "--:--" when empty. */
function timeField(n: string, kind: "f" | "e", value: string): string {
  const h = value ? String(Number(value.slice(0, 2))) : "";
  const m = value ? String(Math.floor(Number(value.slice(3)) / 5) * 5).padStart(2, "0") : "00";
  return `<span class="tm"><button type="button" class="tbtn" data-t="${kind}" aria-label="${kind === "f" ? "開始" : "終了"}時刻">${value ? `${h.padStart(2, "0")}:${m}` : "--:--"}</button><input type="hidden" name="${n}_${kind}h" data-k="${kind}h" value="${h}"><input type="hidden" name="${n}_${kind}m" data-k="${kind}m" value="${m}"></span>`;
}

function itemRow(dd: string, k: number, it: CalItem, deletable: boolean): string {
  const n = `it_${dd}_${k}`;
  return `<div class="it">${timeField(n, "f", it.from)}<span>〜</span>${timeField(n, "e", it.to)}<span class="tx"><input type="text" name="${n}_t" value="${escapeHtml(it.text)}" maxlength="40" placeholder="予定" aria-label="予定の内容">${deletable ? `<button type="submit" name="del" value="${dd}_${k}" class="xbtn" formnovalidate>削除</button>` : ""}</span></div>`;
}

/** "HH:MM" from the hour and minute fields ("" when the hour is empty). */
function readTime(form: FormData, name: string): string {
  const h = String(form.get(`${name}h`) ?? "");
  if (!/^\d{1,2}$/.test(h) || Number(h) > 23) return "";
  const m = String(form.get(`${name}m`) ?? "00");
  const mm = /^\d{1,2}$/.test(m) && Number(m) <= 59 ? Math.floor(Number(m) / 5) * 5 : 0;
  return `${h.padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
}

/** One day of the form: kept only when it differs from the usual week. `del` is "DD_k" of a memo to drop. */
function parseDay(form: FormData, ym: string, dd: string, routine: BusyMap, del: string): CalDay | null {
  const date = `${ym}-${dd}`;
  const items: CalItem[] = [];
  for (let k = 0; k < MAX_ITEMS_PER_DAY + 2; k += 1) {
    if (del === `${dd}_${k}`) continue;
    const text = String(form.get(`it_${dd}_${k}_t`) ?? "").trim().slice(0, 40);
    if (!text) continue;
    const from = readTime(form, `it_${dd}_${k}_f`);
    let to = readTime(form, `it_${dd}_${k}_e`);
    if (!from || to <= from) to = ""; // the end must come after the start
    items.push({ from, to, text });
    if (items.length >= MAX_ITEMS_PER_DAY) break;
  }
  const checked = new Set<Slot>(SLOTS.filter((s) => form.get(`b_${dd}_${s}`) === "1"));
  for (const it of items) for (const s of slotsOfRange(it.from, it.to)) checked.add(s);
  const busy = SLOTS.filter((s) => checked.has(s));
  const usual = routine[String(dow(date))] ?? [];
  const day: CalDay = {};
  if (busy.join() !== usual.join()) day.busy = busy;
  if (form.get(`g_${dd}`) === "1") day.gym = true;
  if (items.length) day.items = items;
  return day.busy !== undefined || day.gym || day.items ? day : null;
}

/** Reads the month form: every day of the month. */
export function parseMonthForm(form: FormData, ym: string, routine: BusyMap): CalMonth {
  const out: CalMonth = {};
  const del = String(form.get("del") ?? "");
  for (let n = 1; n <= daysInMonth(ym); n += 1) {
    const dd = String(n).padStart(2, "0");
    const day = parseDay(form, ym, dd, routine, del);
    if (day) out[`${ym}-${dd}`] = day;
  }
  return out;
}

export async function saveMonthForm(kv: KvLike, form: FormData): Promise<string> {
  const ym = String(form.get("month") ?? "");
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(ym)) return "";
  await saveMonth(kv, ym, parseMonthForm(form, ym, await loadRoutine(kv)));
  return ym;
}

/** Saves one day (the form under the calendar) and leaves the rest of the month as it was. */
export async function saveDayForm(kv: KvLike, form: FormData): Promise<string | null> {
  const date = String(form.get("date") ?? "");
  if (!isDate(date)) return null;
  const ym = date.slice(0, 7);
  const month = await loadMonth(kv, ym);
  const day = parseDay(form, ym, date.slice(8), await loadRoutine(kv), String(form.get("del") ?? ""));
  if (day) month[date] = day;
  else delete month[date];
  await saveMonth(kv, ym, month);
  return date;
}

// ---- END OF calendar-view.ts ----