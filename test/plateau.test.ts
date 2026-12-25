import { describe, expect, it } from "vitest";
import { findPlateaus } from "../src/plateau";
import { adviseExercises, type ExerciseSettings, type StoredWorkout } from "../src/weekly-report";

const TODAY = "2026-12-25";
let id = 0;
const session = (exercise: string, date: string, kg: number | null, reps: number[], restSec = 90, venue?: "gym"): StoredWorkout =>
	({
		activityId: String(++id),
		date,
		name: "腕",
		...(venue ? { venue } : {}),
		exercises: [{ exercise, category: null, sets: reps.map((r) => ({ reps: r, weightKg: kg, durationSec: 40, restSec })) }],
	}) as StoredWorkout;
const find = (workouts: StoredWorkout[], settings: ExerciseSettings = {}) => findPlateaus(workouts, adviseExercises(workouts, settings, TODAY), TODAY);

const CURL = "インクライン・ダンベル・バイセプス・カール";
const dates = ["2026-11-20", "2026-11-25", "2026-12-01", "2026-12-06", "2026-12-13", "2026-12-18", "2026-12-21"];
const same = (n: number, kg = 12, rest = 90) => dates.slice(-n).map((d) => session(CURL, d, kg, [12, 9, 8], rest));

describe("findPlateaus", () => {
	it("needs three sessions without progress", () => {
		expect(find(same(2))).toEqual([]);
		expect(find(same(3))).toMatchObject([{ exercise: CURL, sessions: 3, step: "rest" }]);
	});

	it("more reps start the count again", () => {
		const w = same(4);
		w[2] = session(CURL, dates[5]!, 12, [12, 10, 8]);
		expect(find(w)).toEqual([]);
	});

	it("goes on to a lighter weight after five sessions, or at once when the rests are long already", () => {
		expect(find(same(5))).toMatchObject([{ step: "lighter", nextWeightKg: 11 }]);
		expect(find(same(3, 12, 120))).toMatchObject([{ step: "lighter", nextWeightKg: 11 }]);
		expect(find(same(3, 29, 120))).toMatchObject([{ step: "lighter", nextWeightKg: 26 }]);
	});

	it("suggests another exercise after four weeks, or when a lighter weight was tried", () => {
		expect(find(same(7))).toMatchObject([{ step: "swap", nextWeightKg: null }]);
		const w = [session(CURL, "2026-11-20", 12, [12, 9, 8]), session(CURL, "2026-11-25", 11, [12, 12, 12]), ...same(3)];
		expect(find(w)).toMatchObject([{ step: "swap" }]);
	});

	it("tells a rest-pause exercise to count straight reps", () => {
		expect(find(same(3), { [CURL]: { style: "restpause" } })).toMatchObject([{ step: "straight" }]);
	});

	it("a machine at the end of its stack is never told to go lighter", () => {
		const w = dates.slice(-3).map((d) => session("レッグプレス", d, 158, [12, 12, 12], 120, "gym"));
		expect(find(w)).toMatchObject([{ step: "limit", nextWeightKg: null }]);
	});

	it("a machine goes down along its stack", () => {
		const w = dates.slice(-3).map((d) => session("スレッドチェストプレス", d, 76, [9, 8, 6], 120, "gym"));
		expect(find(w)).toMatchObject([{ step: "lighter", nextWeightKg: 66 }]);
	});

	it("leaves out a weight-up that is due, a chosen hold, and exercises not done lately", () => {
		expect(find(dates.slice(-3).map((d) => session(CURL, d, 12, [15, 15, 15])))).toEqual([]);
		expect(find(same(3), { [CURL]: { holdUntil: "2027-01-10" } })).toEqual([]);
		expect(find(["2026-11-10", "2026-11-14", "2026-11-18"].map((d) => session(CURL, d, 12, [12, 9, 8])))).toEqual([]);
	});

	it("bodyweight exercises work without a weight", () => {
		expect(find(dates.slice(-5).map((d) => session("プルアップ", d, null, [7, 7, 6])))).toMatchObject([{ step: "rest", weightKg: null }]);
	});
});
