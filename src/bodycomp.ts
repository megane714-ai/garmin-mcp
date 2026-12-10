/**
 * Body composition sheets from a high-accuracy scale (e.g. TANITA MC-780A), sent as a photo to the Telegram bot.
 *
 *  - extractBodyComp: Gemini reads the photo of the sheet and returns the numbers as JSON.
 *  - normalizeBodyComp: checks the numbers against each other (a misread digit shows up as a mismatch).
 *  - The person confirms the numbers with a button before anything is saved.
 *  - evaluateBodyComp: the evaluation is worked out in code, so every number in it can be traced.
 * The home scale (Health Planet) reads differently from this scale, so a goal of the home scale is never compared with these numbers.
 */
import { GEMINI_FALLBACK_MODELS, shiftDate, type KvLike, type LlmEnv } from "./weekly-report";

const KEY = "bodycomp:records";
const MAX_RECORDS = 40;
export const DEFAULT_DEVICE = "高精度体組成計";
/** Body fat % at which the abdominal muscles start to show for a man, and the next step. */
export const ABS_VISIBLE_PERCENT = 15;
export const ABS_CLEAR_PERCENT = 12;

export interface BodyComp {
  date: string;
  device: string;
  heightCm: number | null;
  weightKg: number;
  bodyFatPercent: number;
  fatMassKg: number;
  muscleMassKg: number | null;
  /** weight - fat mass (computed) */
  leanMassKg: number;
  bodyWaterKg: number | null;
  boneMassKg: number | null;
  bmi: number | null;
  bmrKcal: number | null;
  visceralFatLevel: number | null;
  smi: number | null;
  limbMuscleKg: number | null;
  trunkMuscleKg: number | null;
  armMuscleKg: [number, number] | null;
  legMuscleKg: [number, number] | null;
  trunkFatPercent: number | null;
}

type Raw = Record<string, unknown>;
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : null);
const round1 = (n: number): number => Math.round(n * 10) / 10;
const pair = (v: unknown): [number, number] | null => {
  const o = (v ?? {}) as Raw;
  const l = num(o.left);
  const r = num(o.right);
  return l !== null && r !== null ? [l, r] : null;
};

// ---------------------------------------------------------------- Reading the photo

const PROMPT = `これは体組成計（TANITA）の測定結果の用紙の写真です。「今回」の列の値だけを読み取り、JSONだけを返してください。
前回値・初回値・標準範囲・グラフの目盛りの数字は使いません。読み取れない項目は null にします。推測で補わないでください。
項目（数値は小数をそのまま。単位は付けない）：
measuredAt（測定日。YYYY-MM-DD）, heightCm（身長）, weightKg（体重）, bodyFatPercent（体脂肪率）, fatMassKg（脂肪量）, muscleMassKg（筋肉量）, bodyWaterKg（体水分量）, boneMassKg（推定骨量）, bmi, bmrKcal（基礎代謝量）, visceralFatLevel（内臓脂肪レベル）, smi, limbMuscleKg（四肢骨格筋量）, trunkMuscleKg（体幹部の筋肉量）, armMuscleKg（{left, right}：左右の腕の筋肉量）, legMuscleKg（{left, right}：左右の脚の筋肉量）, trunkFatPercent（体幹部の体脂肪率）
氏名や施設名などの個人情報は、返さないでください。`;

export type ExtractResult = { ok: true; raw: Raw } | { ok: false; error: string };

export async function extractBodyComp(env: LlmEnv, base64: string, mimeType: string, fetchImpl: typeof fetch = fetch): Promise<ExtractResult> {
  if (!env.GEMINI_API_KEY) return { ok: false, error: "画像を読み取るGeminiのキーが設定されていません。" };
  const models = [...new Set([env.GEMINI_MODEL, ...GEMINI_FALLBACK_MODELS].filter((m): m is string => Boolean(m)))];
  let last = "読み取りに失敗しました。";
  const deadline = Date.now() + 100_000;
  for (const model of models) {
    if (Date.now() > deadline) break;
    let response: Response | null = null;
    // reading a table needs little thinking: ask for a short one first (some models refuse the setting, then it is sent without)
    for (const thinking of [true, false]) {
      try {
        response = await fetchImpl(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
          body: JSON.stringify({
            contents: [{ role: "user", parts: [{ text: PROMPT }, { inlineData: { mimeType, data: base64 } }] }],
            generationConfig: { temperature: 0, maxOutputTokens: 8192, responseMimeType: "application/json", ...(thinking ? { thinkingConfig: { thinkingLevel: "low" } } : {}) },
          }),
          signal: AbortSignal.timeout(35_000),
        });
      } catch {
        response = null;
        break;
      }
      if (response.status !== 400 || !thinking) break;
    }
    if (!response) {
      last = "Geminiが時間内に答えませんでした。";
      continue;
    }
    if (response.status === 404 || response.status === 429 || response.status >= 500) {
      last = `Geminiが混み合っています（${response.status}）。`;
      continue;
    }
    if (!response.ok) return { ok: false, error: `Geminiがエラーを返しました（${response.status}）。` };
    const json = (await response.json()) as { candidates?: { finishReason?: string; content?: { parts?: { text?: string; thought?: boolean }[] } }[] };
    const candidate = json.candidates?.[0];
    if (candidate?.finishReason === "MAX_TOKENS") {
      last = "読み取りの途中で切れました。";
      continue;
    }
    const text = (candidate?.content?.parts ?? []).filter((p) => !p.thought).map((p) => p.text ?? "").join("").trim().replace(/^```(?:json)?\s*|\s*```$/g, "");
    try {
      const parsed = JSON.parse(text) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return { ok: true, raw: parsed as Raw };
    } catch {
      // fall through to the next model
    }
    last = "用紙の数値を読み取れませんでした。";
  }
  return { ok: false, error: last };
}

// ---------------------------------------------------------------- Checking the numbers

export function normalizeBodyComp(raw: Raw, today: string, device = DEFAULT_DEVICE): { record: BodyComp | null; problems: string[] } {
  const problems: string[] = [];
  const date = typeof raw.measuredAt === "string" && /^\d{4}-\d{2}-\d{2}$/.test(raw.measuredAt) ? raw.measuredAt : null;
  const weight = num(raw.weightKg);
  const bf = num(raw.bodyFatPercent);
  if (!date) problems.push("測定日が読み取れません");
  else if (date > today || date < shiftDate(today, -3 * 366)) problems.push(`測定日（${date}）が、おかしい可能性があります`);
  if (weight === null || weight < 30 || weight > 250) problems.push("体重が読み取れません");
  if (bf === null || bf < 3 || bf > 60) problems.push("体脂肪率が読み取れません");
  if (!date || weight === null || bf === null || weight < 30 || weight > 250 || bf < 3 || bf > 60) return { record: null, problems };

  const fatGiven = num(raw.fatMassKg);
  const fat = fatGiven ?? round1((weight * bf) / 100);
  if (fatGiven !== null && Math.abs(weight * bf / 100 - fatGiven) > 1) problems.push(`脂肪量（${fatGiven}kg）が、体重×体脂肪率（約${round1((weight * bf) / 100)}kg）と合いません`);
  const muscle = num(raw.muscleMassKg);
  const bone = num(raw.boneMassKg);
  const lean = round1(weight - fat);
  if (muscle !== null && bone !== null && Math.abs(muscle + bone - lean) > 2) problems.push(`筋肉量＋骨量（${round1(muscle + bone)}kg）が、除脂肪量（${lean}kg）と合いません`);
  if (muscle !== null && muscle > weight) problems.push("筋肉量が体重より大きくなっています");
  const level = num(raw.visceralFatLevel);
  const record: BodyComp = {
    date,
    device,
    heightCm: num(raw.heightCm),
    weightKg: weight,
    bodyFatPercent: bf,
    fatMassKg: fat,
    muscleMassKg: muscle,
    leanMassKg: lean,
    bodyWaterKg: num(raw.bodyWaterKg),
    boneMassKg: bone,
    bmi: num(raw.bmi),
    bmrKcal: num(raw.bmrKcal),
    visceralFatLevel: level !== null && level >= 1 && level <= 30 ? level : null,
    smi: num(raw.smi),
    limbMuscleKg: num(raw.limbMuscleKg),
    trunkMuscleKg: num(raw.trunkMuscleKg),
    armMuscleKg: pair(raw.armMuscleKg),
    legMuscleKg: pair(raw.legMuscleKg),
    trunkFatPercent: num(raw.trunkFatPercent),
  };
  return { record, problems };
}

// ---------------------------------------------------------------- Store

export async function loadBodyComps(kv: KvLike): Promise<BodyComp[]> {
  try {
    const parsed = JSON.parse((await kv.get(KEY)) ?? "[]") as BodyComp[];
    return Array.isArray(parsed) ? parsed.filter((r) => r && typeof r.date === "string" && typeof r.weightKg === "number").sort((a, b) => a.date.localeCompare(b.date)) : [];
  } catch {
    return [];
  }
}

export async function saveBodyComp(kv: KvLike, record: BodyComp): Promise<BodyComp[]> {
  const all = (await loadBodyComps(kv)).filter((r) => r.date !== record.date);
  all.push(record);
  all.sort((a, b) => a.date.localeCompare(b.date));
  const kept = all.slice(-MAX_RECORDS);
  await kv.put(KEY, JSON.stringify(kept));
  return kept;
}

// ---------------------------------------------------------------- Texts

const ymd = (d: string): string => d.replace(/-/g, "/");
const signed = (n: number, unit: string, digits = 1): string => `${n > 0 ? "+" : n < 0 ? "−" : "±"}${Math.abs(n).toFixed(digits)}${unit}`;

/** The numbers as read, for the confirmation message. */
export function describeRead(r: BodyComp): string {
  const parts = [
    `測定日 ${ymd(r.date)}`,
    `体重 ${r.weightKg}kg`,
    `体脂肪率 ${r.bodyFatPercent}%`,
    `脂肪量 ${r.fatMassKg}kg`,
    r.muscleMassKg !== null ? `筋肉量 ${r.muscleMassKg}kg` : null,
    r.boneMassKg !== null ? `推定骨量 ${r.boneMassKg}kg` : null,
    r.bmi !== null ? `BMI ${r.bmi}` : null,
    r.bmrKcal !== null ? `基礎代謝 ${r.bmrKcal}kcal` : null,
    r.visceralFatLevel !== null ? `内臓脂肪レベル ${r.visceralFatLevel}` : null,
    r.smi !== null ? `SMI ${r.smi}` : null,
    r.armMuscleKg ? `腕の筋肉量 左${r.armMuscleKg[0]}/右${r.armMuscleKg[1]}kg` : null,
    r.legMuscleKg ? `脚の筋肉量 左${r.legMuscleKg[0]}/右${r.legMuscleKg[1]}kg` : null,
  ];
  return parts.filter(Boolean).map((p) => `・${p}`).join("\n");
}

/** Weight and fat to lose to reach a body fat %, keeping the lean mass. */
export function distanceToBodyFat(r: BodyComp, percent: number): { fatToLoseKg: number; targetWeightKg: number } {
  const targetWeight = r.leanMassKg / (1 - percent / 100);
  return { fatToLoseKg: round1(Math.max(0, r.fatMassKg - (targetWeight - r.leanMassKg))), targetWeightKg: round1(targetWeight) };
}

export function evaluateBodyComp(latest: BodyComp, previous: BodyComp | null): string {
  const lines: string[] = [`■体組成の評価（${ymd(latest.date)} 測定）`];
  lines.push(`・体重 ${latest.weightKg}kg ／ 体脂肪率 ${latest.bodyFatPercent}% ／ 脂肪量 ${latest.fatMassKg}kg${latest.muscleMassKg !== null ? ` ／ 筋肉量 ${latest.muscleMassKg}kg` : ""} ／ 除脂肪量 ${latest.leanMassKg}kg`);
  const more = [latest.bmi !== null ? `BMI ${latest.bmi}` : null, latest.bmrKcal !== null ? `基礎代謝 ${latest.bmrKcal}kcal` : null, latest.smi !== null ? `SMI ${latest.smi}` : null].filter(Boolean);
  if (more.length) lines.push(`・${more.join(" ／ ")}`);

  if (previous) {
    const dWeight = round1(latest.weightKg - previous.weightKg);
    const dFat = round1(latest.fatMassKg - previous.fatMassKg);
    const dBf = round1(latest.bodyFatPercent - previous.bodyFatPercent);
    const dLean = round1(latest.leanMassKg - previous.leanMassKg);
    const dMuscle = latest.muscleMassKg !== null && previous.muscleMassKg !== null ? round1(latest.muscleMassKg - previous.muscleMassKg) : null;
    lines.push(`・前回（${ymd(previous.date)}）との差：体重 ${signed(dWeight, "kg")} ／ 体脂肪率 ${signed(dBf, "ポイント")} ／ 脂肪量 ${signed(dFat, "kg")}${dMuscle !== null ? ` ／ 筋肉量 ${signed(dMuscle, "kg")}` : ""} ／ 除脂肪量 ${signed(dLean, "kg")}`);
    const fatUp = dFat >= 0.5;
    const fatDown = dFat <= -0.5;
    const leanUp = dLean >= 0.5;
    const leanDown = dLean <= -0.5;
    let view: string;
    if (fatDown && !leanDown) view = "脂肪が減り、筋肉は保てています。体型づくりの良い方向です。";
    else if (fatDown && leanDown) view = "脂肪は減りましたが、筋肉も減っています。たんぱく質の確保と、筋トレでの重量維持を意識してください。";
    else if (fatUp && leanUp) view = "脂肪も筋肉も増えています。増量としては自然な変化ですが、脂肪の増え方が大きいと、あとの減量が長くなります。";
    else if (fatUp) view = "脂肪が増え、筋肉は増えていません。体型づくりの方向とは逆なので、食事（摂取カロリーとたんぱく質）の見直しと、筋トレの継続が必要です。";
    else view = "大きな変化はありません。";
    lines.push(`・見立て：${view}（体組成計の誤差は、±0.5kg程度あります。1回の差より、数回の流れで見てください。）`);
  }

  const toVisible = distanceToBodyFat(latest, ABS_VISIBLE_PERCENT);
  if (latest.bodyFatPercent > ABS_VISIBLE_PERCENT) {
    const weeksSlow = Math.ceil(toVisible.fatToLoseKg / 0.25);
    const weeksFast = Math.ceil(toVisible.fatToLoseKg / 0.5);
    lines.push(`・腹筋が見える目安（体脂肪率${ABS_VISIBLE_PERCENT}%）まで：脂肪量をあと約${toVisible.fatToLoseKg}kg。筋肉量を保てば、体重は約${toVisible.targetWeightKg}kgです。週0.25〜0.5kgのペースで、約${weeksFast}〜${weeksSlow}週です。`);
    const clear = distanceToBodyFat(latest, ABS_CLEAR_PERCENT);
    lines.push(`・割れ目がはっきりする目安（体脂肪率${ABS_CLEAR_PERCENT}%前後）は、脂肪量があと約${clear.fatToLoseKg}kg、体重は約${clear.targetWeightKg}kgです。`);
  } else {
    lines.push(`・体脂肪率は、腹筋が見える目安（${ABS_VISIBLE_PERCENT}%）の範囲です。ここからは、筋肉量を増やす段階です。`);
  }

  if (latest.visceralFatLevel !== null) {
    lines.push(`・内臓脂肪レベル ${latest.visceralFatLevel}：${latest.visceralFatLevel <= 9 ? "標準の範囲です。" : latest.visceralFatLevel <= 14 ? "「やや過剰」の範囲の入り口です。体脂肪を減らすと下がりやすい項目です。" : "「過剰」の範囲です。健診などで、医師にも相談してください。"}`);
  }
  const balance = (name: string, p: [number, number] | null): string | null => {
    if (!p) return null;
    const diff = Math.abs(p[0] - p[1]) / Math.max(p[0], p[1]);
    return `${name} ${p[0]}/${p[1]}kg（${diff <= 0.05 ? "左右ほぼ同じ" : `左右差 ${Math.round(diff * 100)}%`}）`;
  };
  const sides = [balance("腕", latest.armMuscleKg), balance("脚", latest.legMuscleKg)].filter(Boolean);
  if (sides.length) lines.push(`・左右の筋肉量：${sides.join(" ／ ")}`);
  if (latest.trunkFatPercent !== null) lines.push(`・体幹部の体脂肪率は ${latest.trunkFatPercent}% です。`);
  lines.push("※この数値は、この測定に使った体組成計のものです。家の体重計は測り方が違い、体脂肪率の値がずれます。目標の確認は、同じ体組成計どうしで比べてください。");
  return lines.join("\n");
}

/** A line for the "設定のお願い" part of a report when a new measurement is due. */
export function bodyCompReminder(records: BodyComp[], today: string): string | null {
  const last = records[records.length - 1];
  if (!last) return "・高精度の体組成計の測定結果が、まだ登録されていません。測定したら、用紙の写真をボットに送ってください。";
  const days = Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${last.date}T00:00:00Z`)) / 86400000);
  return days >= 90 ? `・高精度の体組成計の測定から${days}日たちました（前回 ${ymd(last.date)}）。測定したら、用紙の写真をボットに送ってください。` : null;
}

// ---- END OF bodycomp.ts ----