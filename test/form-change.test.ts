import { describe, expect, it } from "vitest";
import { findPlateaus } from "../src/plateau";
import { standardFor, strengthLevels } from "../src/strength-level";
import { adviseExercises, detectRecords, loadExerciseSettings, markPullupFormOnce, saveExerciseSettings, type StoredWorkout } from "../src/weekly-report";
import { FakeKV } from "./helpers";

const PULL = "プルアップ";
const w = (date: string, reps: number[], exercise = PULL): StoredWorkout => ({
	activityId: date + exercise,
	date,
	name: "背中",
	source: "garmin",
	exercises: [{ exercise, category: null, sets: reps.map((r) => ({ reps: r, weightKg: 0, restSec: 90 })) }],
});
const OLD = [w("2026-12-12", [6, 6, 6]), w("2026-12-19", [6, 6, 6, 6, 5]), w("2026-12-22", [7, 7, 7, 6, 6]), w("2026-12-27", [6, 7, 5])];
const settings = { [PULL]: { formSince: "2026-12-28", repMin: 3, repMax: 5 } };
const level = (list: StoredWorkout[], today: string, s = {}) => strengthLevels(list, 80, today, s)[0]?.exercises.map((e) => [e.exercise, e.e1rmKg]);

describe("a change of form", () => {
	it("is marked once for pull-ups and survives saving the settings page", async () => {
		const kv = new FakeKV();
		await saveExerciseSettings(kv.asKV(), { [PULL]: { repMin: 3, repMax: 5 }, a: { straightSince: "2026-12-25" } });
		expect(await markPullupFormOnce(kv.asKV())).toBe(true);
		expect(await loadExerciseSettings(kv.asKV())).toEqual({ [PULL]: { repMin: 3, repMax: 5, formSince: "2026-12-28" }, a: { straightSince: "2026-12-25" } });
		await saveExerciseSettings(kv.asKV(), {});
		expect((await loadExerciseSettings(kv.asKV()))[PULL]).toEqual({ formSince: "2026-12-28" });
		expect(await markPullupFormOnce(kv.asKV())).toBe(false);
	});

	it("rests the judgement until there is a session with the new form", () => {
		const a = adviseExercises(OLD, settings, "2026-12-28")[0]!;
		expect(a.action).toBe("hold");
		expect(a.reason).toContain("フォームを変えて");
		expect(level(OLD, "2026-12-28", settings)).toBeUndefined();
	});

	it("compares new reps only with new reps", () => {
		const list = [...OLD, w("2026-12-30", [3, 3, 3]), w("2027-01-03", [4, 3, 3])];
		expect(level(list, "2027-01-03")).toEqual([[PULL, 7]]);
		expect(level(list, "2027-01-03", settings)).toEqual([[PULL, 4]]);
		expect(detectRecords(list.slice(-1), list.slice(0, -1))).toEqual([]);
		expect(detectRecords(list.slice(-1), list.slice(0, -1), settings).map((r) => r.exercise)).toEqual([PULL]);
		expect(findPlateaus(list, adviseExercises(list, settings, "2027-01-03"), "2027-01-03", settings)).toEqual([]);
	});

	it("assisted pull-ups have no strength standard", () => {
		expect(standardFor("チューブアシステッドプルアップ")).toBeNull();
		expect(standardFor("アシスト懸垂")).toBeNull();
		expect(standardFor(PULL)?.key).toBe("pullup");
	});
});
