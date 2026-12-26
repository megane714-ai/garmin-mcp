import { afterEach, describe, expect, it, vi } from "vitest";
import { todayTarget, watchRepFloor } from "../src/history";
import { findPlateaus } from "../src/plateau";
import { FakeKV } from "./helpers";
import { adviseExercises, loadExerciseSettings, saveExerciseSettings, type ExerciseSettings, type StoredWorkout } from "../src/weekly-report";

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
const find = (workouts: StoredWorkout[], settings: ExerciseSettings = {}) => findPlateaus(workouts, adviseExercises(workouts, settings, TODAY), TODAY, settings);

const CURL = "インクライン・ダンベル・バイセプス・カール";
const ago = (days: number) => new Date(Date.parse(`${TODAY}T00:00:00Z`) - days * 86400000).toISOString().slice(0, 10);
const at = (days: number[], reps = [12, 9, 8], kg = 12) => days.map((d) => session(CURL, ago(d), kg, reps));

describe("findPlateaus", () => {
	it("a few sessions without a new best are normal", () => {
		expect(find(at([9, 6, 3]))).toEqual([]);
		expect(find(at([18, 14, 11, 7, 4, 1]))).toEqual([]);
		expect(find(at([22, 12, 1]))).toEqual([]);
	});

	it("three weeks: rest; six weeks: another exercise; the weight is never taken down", () => {
		expect(find(at([22, 15, 8, 1]))).toMatchObject([{ exercise: CURL, sessions: 4, step: "rest" }]);
		expect(find(at([29, 20, 10, 1]))).toMatchObject([{ step: "rest" }]);
		expect(find(at([43, 30, 15, 1]))).toMatchObject([{ step: "swap" }]);
	});

	it("more reps start the count again", () => {
		expect(find([...at([29, 20]), ...at([10], [12, 10, 8]), ...at([1])])).toEqual([]);
	});

	it("a lighter weight that did not help leads to another exercise, and its days are not counted as stalled", () => {
		expect(find([...at([50]), ...at([45], [12, 12, 12], 11), ...at([22, 15, 8, 1])])).toMatchObject([{ sessions: 4, step: "swap" }]);
	});

	it("sets that always stop at the same number go on in the last set, and are never made lighter", () => {
		expect(find(at([9, 6, 3], [10, 10, 10]))).toMatchObject([{ step: "push" }]);
		expect(find(at([43, 30, 15, 1], [10, 10, 10]))).toMatchObject([{ step: "push" }]);
		expect(find([...at([20], [10, 10, 10]), ...at([15], [10, 9, 9]), ...at([8, 1], [10, 10, 10])])).toMatchObject([{ step: "push" }]);
	});

	it("tells a rest-pause exercise to count straight reps", () => {
		expect(find(at([9, 6, 3], [12, 12, 12]), { [CURL]: { style: "restpause" } })).toMatchObject([{ step: "straight" }]);
	});

	it("a machine at the end of its stack gets more reps, one below it does not", () => {
		const gym = (name: string, days: number[], kg: number, reps: number[]) => days.map((d) => session(name, ago(d), kg, reps, 120, "gym"));
		expect(find(gym("レッグプレス", [15, 8, 1], 158, [12, 12, 12]))).toMatchObject([{ step: "limit" }]);
		expect(find(gym("スレッドチェストプレス", [22, 15, 8, 1], 76, [9, 8, 6]))).toMatchObject([{ step: "rest" }]);
		expect(find(gym("スレッドチェストプレス", [29, 22, 15, 8, 1], 76, [9, 8, 6]))).toMatchObject([{ step: "rest" }]);
	});

	it("leaves out a weight-up that is due, a chosen hold, and exercises not done lately", () => {
		expect(find(at([29, 20, 10, 1], [15, 15, 15]))).toEqual([]);
		expect(find(at([29, 20, 10, 1]), { [CURL]: { holdUntil: "2027-01-10" } })).toEqual([]);
		expect(find(at([55, 45, 35, 25]))).toEqual([]);
	});

	it("bodyweight exercises work without a weight", () => {
		expect(find([29, 20, 10, 1].map((d) => session("プルアップ", ago(d), null, [7, 7, 6])))).toMatchObject([{ step: "rest", weightKg: null }]);
	});
});

describe("watchRepFloor", () => {
	const sets = (reps: (number | null)[]) => reps.map((r) => ({ reps: r }));
	it("is the lower end of the range, whatever was done last time", () => {
		expect(watchRepFloor(undefined, [8, 12], sets([12, 8, 6]))).toBe(8);
		expect(watchRepFloor({ atLimit: false } as never, [6, 10], sets([12, 12, 12]))).toBe(6);
	});
	it("on a machine at its limit, is what every set reached, up to 20", () => {
		const limit = { atLimit: true } as never;
		expect(watchRepFloor(limit, [6, 10], sets([14, 13, 12]))).toBe(12);
		expect(watchRepFloor(limit, [6, 10], sets([25, 24, 23]))).toBe(20);
		expect(watchRepFloor(limit, [10, 15], sets([null, 8]))).toBe(10);
	});
});

describe("todayTarget", () => {
	it("never asks for fewer reps than last time", () => {
		const target = todayTarget({ date: TODAY, sets: [12, 9, 8].map((reps) => ({ reps, weightKg: 24, durationSec: 40, restSec: 90 })), e1rm: null } as never, undefined, [6, 10]);
		expect(target?.reps).toEqual([12, 10, 9]);
	});

	it("names a pass line (the same as last time), a challenge (+1) and the distance to the top", () => {
		const target = todayTarget({ date: TODAY, sets: [10, 9, 8].map((reps) => ({ reps, weightKg: 24, durationSec: 40, restSec: 90 })), e1rm: null } as never, undefined, [8, 12]);
		expect(target?.text).toContain("合格＝前回と同じ（10・9・8回）");
		expect(target?.text).toContain("挑戦＝");
		expect(target?.text).toContain("全セット12回まで、あと合計9回");
	});

	it("at the top of the range it asks to keep it", () => {
		const target = todayTarget({ date: TODAY, sets: [12, 12, 12].map((reps) => ({ reps, weightKg: 24, durationSec: 40, restSec: 90 })), e1rm: null } as never, undefined, [8, 12]);
		expect(target?.text).toContain("維持できれば、次回は重量アップ");
	});
});

describe("going from rest-pause to straight sets", () => {
	afterEach(() => vi.useRealTimers());
	const straight = { style: "straight", repMin: 8, repMax: 12 } as const;
	const advise = (w: StoredWorkout[], settings: ExerciseSettings) => adviseExercises(w, settings, TODAY)[0]!;

	it("does not judge the reps from before the change", () => {
		const old = at([12, 8, 4], [12, 12, 12]);
		expect(advise(old, { [CURL]: straight }).action).toBe("increase");
		const settings = { [CURL]: { ...straight, straightSince: ago(2) } };
		expect(advise(old, settings).action).toBe("hold");
		expect(find(old, settings)).toEqual([]);
		// the first full session after it is confirmed once more, as after any change
		expect(advise([...old, ...at([1], [12, 12, 12])], settings).action).toBe("hold");
		expect(advise([...old, ...at([2, 1], [12, 12, 12])], settings).action).toBe("increase");
	});

	it("the day is kept when the settings are saved, whichever screen does it", async () => {
		vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-24T16:00:00Z") });
		const kv = new FakeKV().asKV();
		await saveExerciseSettings(kv, { a: { style: "restpause" }, b: { style: "restpause" }, c: { repMax: 10 } });
		await saveExerciseSettings(kv, { a: { style: "straight" }, c: { repMax: 10 } });
		expect(await loadExerciseSettings(kv)).toEqual({ a: { style: "straight", straightSince: "2026-12-25" }, b: { straightSince: "2026-12-25" }, c: { repMax: 10 } });
		vi.setSystemTime(new Date("2027-01-10T00:00:00Z"));
		await saveExerciseSettings(kv, { a: { repMax: 12 }, b: { style: "restpause" } });
		expect(await loadExerciseSettings(kv)).toEqual({ a: { repMax: 12, straightSince: "2026-12-25" }, b: { style: "restpause" } });
	});
});

describe("weight-up decided by the first set, where 1 kg is a small step", () => {
	const PRESS = "インクライン・ダンベル・ベンチプレス"; // 6 to 10 reps
	const advise = (kg: number, all: number[][], settings: ExerciseSettings = {}, name = PRESS) =>
		adviseExercises(all.map((r, i) => session(name, ago((all.length - i) * 4), kg, r)), settings, TODAY)[0]!;

	it("goes up when the first set was at the top twice and the last one can keep the lower limit", () => {
		expect(advise(29, [[10, 9, 8], [11, 9, 8]])).toMatchObject({ action: "increase", nextWeightKg: 30 });
	});

	it("does not go up after one session, on a weak last set, or when an earlier session was at another weight", () => {
		expect(advise(29, [[9, 8, 8], [10, 9, 8]]).action).toBe("add_reps");
		expect(advise(29, [[10, 8, 7], [10, 8, 7]]).action).toBe("add_reps");
		const w = [session(PRESS, ago(8), 28, [10, 9, 8]), session(PRESS, ago(4), 29, [10, 9, 8])];
		expect(adviseExercises(w, {}, TODAY)[0]!.action).toBe("add_reps");
	});

	it("light dumbbells still need every set at the top", () => {
		const curl = { [CURL]: { repMin: 8, repMax: 12 } };
		expect(advise(12, [[12, 11, 11], [12, 11, 11]], curl, CURL).action).toBe("add_reps");
		expect(advise(19, [[10, 9, 9], [10, 9, 9]]).action).toBe("add_reps");
		expect(advise(20, [[10, 9, 9], [10, 9, 9]])).toMatchObject({ action: "increase", nextWeightKg: 21 });
	});

	it("respects a hold, rest-pause, a longer confirmation and the heaviest dumbbells", () => {
		const good = [[10, 9, 9], [10, 9, 9]];
		expect(advise(29, good, { [PRESS]: { holdUntil: "2027-01-10" } }).action).toBe("hold_weight");
		expect(advise(29, good, { [PRESS]: { style: "restpause" } }).action).toBe("hold_restpause");
		expect(advise(29, good, { [PRESS]: { confirmSessions: 3 } }).action).toBe("add_reps");
		expect(advise(40, good).action).not.toBe("increase");
	});
});
