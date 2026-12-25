/**
 * get_activity_sets: the strength-training sets of one activity (exercise, reps, weight, rest).
 *
 * The tools in tools.ts only see Garmin's JSON summaries, which count sets and reps but don't
 * name the exercises or weights. The activity's original file does, so this downloads it from the
 * Personal API (a ZIP holding one .fit file), unpacks it and reads the "set" messages.
 * No dependencies: the ZIP is unpacked with the runtime's DecompressionStream and the FIT file
 * is read by hand. Read-only: nothing is changed in the Garmin account.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { GARMIN_API_BASE, GarminApiError, type GarminClient } from "./garmin";

// ---------------------------------------------------------------- ZIP

/** Returns the bytes of the first .fit file inside a ZIP (or the input itself if it already is a FIT file). */
export async function extractFit(data: Uint8Array): Promise<Uint8Array> {
  if (isFit(data)) return data;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);

  // End of central directory record: scan backwards for its signature.
  let eocd = -1;
  for (let i = data.length - 22; i >= Math.max(0, data.length - 22 - 65535); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("The downloaded file is not a ZIP or FIT file.");

  const entryCount = view.getUint16(eocd + 10, true);
  let pos = view.getUint32(eocd + 16, true);
  for (let n = 0; n < entryCount; n++) {
    if (view.getUint32(pos, true) !== 0x02014b50) break;
    const method = view.getUint16(pos + 10, true);
    const compressedSize = view.getUint32(pos + 20, true);
    const nameLength = view.getUint16(pos + 28, true);
    const extraLength = view.getUint16(pos + 30, true);
    const commentLength = view.getUint16(pos + 32, true);
    const localOffset = view.getUint32(pos + 42, true);
    const name = new TextDecoder().decode(data.subarray(pos + 46, pos + 46 + nameLength));
    pos += 46 + nameLength + extraLength + commentLength;

    if (!name.toLowerCase().endsWith(".fit")) continue;
    if (view.getUint32(localOffset, true) !== 0x04034b50) throw new Error("Corrupt ZIP file.");
    const localName = view.getUint16(localOffset + 26, true);
    const localExtra = view.getUint16(localOffset + 28, true);
    const start = localOffset + 30 + localName + localExtra;
    const raw = data.subarray(start, start + compressedSize);
    if (method === 0) return raw;
    if (method === 8) return inflateRaw(raw);
    throw new Error(`Unsupported ZIP compression method ${method}.`);
  }
  throw new Error("No .fit file found inside the downloaded ZIP.");
}

function isFit(data: Uint8Array): boolean {
  return data.length > 14 && data[8] === 0x2e && data[9] === 0x46 && data[10] === 0x49 && data[11] === 0x54; // ".FIT"
}

async function inflateRaw(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([new Uint8Array(bytes)]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// ---------------------------------------------------------------- FIT

type FieldValue = number | string | (number | null)[] | null;
type FitMessage = Record<number, FieldValue>;

interface FieldDef {
  num: number;
  size: number;
  baseType: number;
}
interface MessageDef {
  global: number;
  littleEndian: boolean;
  fields: FieldDef[];
  devBytes: number;
  size: number;
}

// base type number -> [byte size, reader, "invalid" marker]
const BASE_TYPES: Record<number, { size: number; read: (v: DataView, o: number, le: boolean) => number; invalid: number }> = {
  0: { size: 1, read: (v, o) => v.getUint8(o), invalid: 0xff },
  1: { size: 1, read: (v, o) => v.getInt8(o), invalid: 0x7f },
  2: { size: 1, read: (v, o) => v.getUint8(o), invalid: 0xff },
  3: { size: 2, read: (v, o, le) => v.getInt16(o, le), invalid: 0x7fff },
  4: { size: 2, read: (v, o, le) => v.getUint16(o, le), invalid: 0xffff },
  5: { size: 4, read: (v, o, le) => v.getInt32(o, le), invalid: 0x7fffffff },
  6: { size: 4, read: (v, o, le) => v.getUint32(o, le), invalid: 0xffffffff },
  8: { size: 4, read: (v, o, le) => v.getFloat32(o, le), invalid: Number.NaN },
  10: { size: 1, read: (v, o) => v.getUint8(o), invalid: 0 },
  11: { size: 2, read: (v, o, le) => v.getUint16(o, le), invalid: 0xffff },
  12: { size: 4, read: (v, o, le) => v.getUint32(o, le), invalid: 0xffffffff },
  13: { size: 1, read: (v, o) => v.getUint8(o), invalid: 0xff },
};

const MESSAGE_SET = 225;
const MESSAGE_EXERCISE_TITLE = 264;

/** Reads the messages we need (sets and exercise titles) from a FIT file. */
export function readFitMessages(fit: Uint8Array): { sets: FitMessage[]; titles: FitMessage[] } {
  const view = new DataView(fit.buffer, fit.byteOffset, fit.byteLength);
  const headerSize = fit[0]!;
  const end = Math.min(fit.length, headerSize + view.getUint32(4, true));
  const defs = new Map<number, MessageDef>();
  const sets: FitMessage[] = [];
  const titles: FitMessage[] = [];
  let pos = headerSize;

  while (pos < end) {
    const header = fit[pos++]!;
    let localType: number;
    if (header & 0x80) {
      localType = (header >> 5) & 0x03; // compressed timestamp header: a data message
    } else {
      localType = header & 0x0f;
      if (header & 0x40) {
        // Definition message.
        pos += 1; // reserved
        const littleEndian = fit[pos++] === 0;
        const global = view.getUint16(pos, littleEndian);
        pos += 2;
        const fieldCount = fit[pos++]!;
        const fields: FieldDef[] = [];
        let size = 0;
        for (let i = 0; i < fieldCount; i++) {
          fields.push({ num: fit[pos]!, size: fit[pos + 1]!, baseType: fit[pos + 2]! & 0x1f });
          size += fit[pos + 1]!;
          pos += 3;
        }
        let devBytes = 0;
        if (header & 0x20) {
          const devCount = fit[pos++]!;
          for (let i = 0; i < devCount; i++) {
            devBytes += fit[pos + 1]!;
            pos += 3;
          }
        }
        defs.set(localType, { global, littleEndian, fields, devBytes, size: size + devBytes });
        continue;
      }
    }

    const def = defs.get(localType);
    if (!def) throw new Error("Corrupt FIT file: data before definition.");
    if (def.global === MESSAGE_SET || def.global === MESSAGE_EXERCISE_TITLE) {
      const message = readMessage(view, fit, pos, def);
      (def.global === MESSAGE_SET ? sets : titles).push(message);
    }
    pos += def.size;
  }
  return { sets, titles };
}

function readMessage(view: DataView, fit: Uint8Array, start: number, def: MessageDef): FitMessage {
  const message: FitMessage = {};
  let pos = start;
  for (const field of def.fields) {
    if (field.baseType === 7) {
      // string
      const bytes = fit.subarray(pos, pos + field.size);
      const stop = bytes.indexOf(0);
      message[field.num] = new TextDecoder().decode(stop >= 0 ? bytes.subarray(0, stop) : bytes);
    } else {
      const type = BASE_TYPES[field.baseType];
      if (!type) {
        message[field.num] = null;
      } else {
        const count = Math.floor(field.size / type.size);
        const values: (number | null)[] = [];
        for (let i = 0; i < count; i++) {
          const value = type.read(view, pos + i * type.size, def.littleEndian);
          values.push(value === type.invalid || Number.isNaN(value) ? null : value);
        }
        message[field.num] = count === 1 ? values[0]! : values;
      }
    }
    pos += field.size;
  }
  return message;
}

// ---------------------------------------------------------------- Sets

/** FIT exercise_category values, used only when the file has no readable exercise name. */
const CATEGORY_NAMES: Record<number, string> = {
  0: "bench press", 1: "calf raise", 2: "cardio", 3: "carry", 4: "chop", 5: "core", 6: "crunch", 7: "curl",
  8: "deadlift", 9: "flye", 10: "hip raise", 11: "hip stability", 12: "hip swing", 13: "hyperextension",
  14: "lateral raise", 15: "leg curl", 16: "leg raise", 17: "lunge", 18: "olympic lift", 19: "plank",
  20: "plyo", 21: "pull up", 22: "push up", 23: "row", 24: "shoulder press", 25: "shoulder stability",
  26: "shrug", 27: "sit up", 28: "squat", 29: "total body", 30: "triceps extension", 31: "warm up", 32: "run",
};

export interface SetEntry {
  reps: number | null;
  weightKg: number | null;
  durationSec: number | null;
  /** Rest after this set, in seconds (when the file has one). */
  restSec: number | null;
}

export interface ExerciseSummary {
  exercise: string;
  category: string | null;
  setCount: number;
  totalReps: number;
  /** Sum of reps x weight over the sets that have a weight. */
  volumeKg: number;
  /** The heaviest set (most reps on a tie). */
  topSet: { reps: number | null; weightKg: number } | null;
  sets: SetEntry[];
}

export interface ActivitySets {
  totalSets: number;
  totalReps: number;
  totalVolumeKg: number;
  exercises: ExerciseSummary[];
}

const round = (value: number, digits: number): number => {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
};

const first = (value: FieldValue | undefined): number | null =>
  Array.isArray(value) ? (value[0] ?? null) : typeof value === "number" ? value : null;

/** Turns a FIT file into exercises with their sets, in the order first done. */
export function summarizeSets(fit: Uint8Array): ActivitySets | null {
  const { sets, titles } = readFitMessages(fit);

  const names = new Map<string, string>();
  for (const title of titles) {
    const category = first(title[0]);
    const nameId = first(title[1]);
    const text = title[2];
    if (category !== null && nameId !== null && typeof text === "string" && text) names.set(`${category}:${nameId}`, text);
  }

  const exercises = new Map<string, ExerciseSummary>();
  let last: SetEntry | null = null;
  for (const set of sets) {
    const duration = typeof set[0] === "number" ? round(set[0] / 1000, 1) : null;
    if (set[5] === 0) {
      // Rest between sets: belongs to the set before it.
      if (last && last.restSec === null) last.restSec = duration;
      continue;
    }
    if (set[5] !== 1) continue; // only active sets

    const category = first(set[7]);
    const subtype = first(set[8]);
    const key = `${category}:${subtype}`;
    const categoryName = category !== null ? (CATEGORY_NAMES[category] ?? `category ${category}`) : null;
    const name = names.get(key) ?? (categoryName ? `${categoryName}${subtype !== null ? ` #${subtype}` : ""}` : "unknown exercise");

    let exercise = exercises.get(key);
    if (!exercise) {
      exercise = { exercise: name, category: categoryName, setCount: 0, totalReps: 0, volumeKg: 0, topSet: null, sets: [] };
      exercises.set(key, exercise);
    }
    const reps = typeof set[3] === "number" ? set[3] : null;
    const weightKg = typeof set[4] === "number" ? round(set[4] / 16, 2) : null;
    last = { reps, weightKg, durationSec: duration, restSec: null };
    exercise.sets.push(last);
    exercise.setCount += 1;
    exercise.totalReps += reps ?? 0;
    if (weightKg !== null && reps !== null) exercise.volumeKg = round(exercise.volumeKg + weightKg * reps, 1);
    if (weightKg !== null && (!exercise.topSet || weightKg > exercise.topSet.weightKg || (weightKg === exercise.topSet.weightKg && (reps ?? 0) > (exercise.topSet.reps ?? 0)))) {
      exercise.topSet = { reps, weightKg };
    }
  }

  if (!exercises.size) return null;
  const list = [...exercises.values()];
  return {
    totalSets: list.reduce((sum, e) => sum + e.setCount, 0),
    totalReps: list.reduce((sum, e) => sum + e.totalReps, 0),
    totalVolumeKg: round(list.reduce((sum, e) => sum + e.volumeKg, 0), 1),
    exercises: list,
  };
}

// ---------------------------------------------------------------- Download + tool

const DOWNLOAD_TIMEOUT_MS = 25_000;
const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;
const USER_AGENT = "garmin-mcp-worker/1.0";

function fetchFile(url: string, token: string): Promise<Response> {
  return fetch(url, {
    method: "GET",
    headers: { Authorization: `Bearer ${token}`, Accept: "*/*", "User-Agent": USER_AGENT },
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  });
}

/** Downloads the original activity file (a ZIP with the .fit inside). Retries once with a fresh token on 401. */
async function downloadActivityFile(garmin: GarminClient, activityId: string): Promise<Uint8Array> {
  const path = `/download-service/files/activity/${encodeURIComponent(activityId)}`;
  const url = new URL(path, GARMIN_API_BASE).toString();

  let token = await garmin.getAccessToken();
  let response = await fetchFile(url, token);
  if (response.status === 401) {
    await garmin.invalidateToken();
    token = await garmin.getAccessToken();
    response = await fetchFile(url, token);
  }
  if (!response.ok) {
    const hint =
      response.status === 404
        ? "No file exists for that activityId (check it with get_activities)."
        : response.status === 429
          ? "Rate limited by Garmin - wait a bit and try again."
          : response.status === 403
            ? "This Personal API key may not have access to activity files."
            : "";
    throw new GarminApiError(`Garmin API ${response.status} on ${path}. ${hint}`.trim(), response.status, path);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length > MAX_DOWNLOAD_BYTES) {
    throw new GarminApiError("The activity file is too large to read here.", 413, path);
  }
  return bytes;
}

/** The sets of one activity, read from its original file. */
export async function fetchActivitySets(garmin: GarminClient, activityId: string): Promise<Record<string, unknown>> {
  const path = `/download-service/files/activity/${encodeURIComponent(activityId)}`;
  const file = await downloadActivityFile(garmin, activityId);

  let summary: ActivitySets | null;
  try {
    summary = summarizeSets(await extractFit(file));
  } catch (error) {
    throw new GarminApiError(
      `Could not read the activity file: ${error instanceof Error ? error.message : String(error)}`,
      502,
      path,
    );
  }
  if (!summary) {
    return {
      activityId,
      message:
        "This activity's file has no strength sets. It may not be a strength activity, or Garmin may have " +
        "left the set data out of the file it provides through the Personal API.",
    };
  }
  return {
    activityId,
    units: { weight: "kg", duration: "seconds", rest: "seconds" },
    note: "Names, weights and reps are as recorded on the watch; edits made later in Garmin Connect are not included.",
    ...summary,
  };
}

type Run = (tool: string, body: () => Promise<unknown>) => Promise<CallToolResult>;

/** Registers get_activity_sets. `run` is the tool wrapper from tools.ts (logging + error handling). */
export function registerActivitySetsTool(server: McpServer, ctx: { garmin(): GarminClient }, run: Run): void {
  server.registerTool(
    "get_activity_sets",
    {
      title: "Get Garmin strength training sets",
      description:
        "The sets of one strength-training activity, read from its original file: for each exercise (in the order " +
        "first done) the exercise name, every set's reps, weight (kg), set time and the rest after it, plus " +
        "per-exercise totals (sets, reps, volume = reps x weight, heaviest set) and totals for the whole session. " +
        "Use get_activities to find the activityId of a strength workout first. get_activity_details only has " +
        "totals (number of sets and reps), not exercise names or weights.",
      inputSchema: {
        activityId: z
          .union([z.number().int().positive(), z.string().regex(/^\d+$/, "Numeric activityId")])
          .describe("The activityId of a strength activity, as returned by get_activities."),
      },
      annotations: {
        title: "Get Garmin strength training sets",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ activityId }) => run("get_activity_sets", async () => fetchActivitySets(ctx.garmin(), String(activityId))),
  );
}