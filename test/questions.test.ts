import { describe, expect, it } from "vitest";
import { applyAnswer, pendingQuestions } from "../src/questions";
import { adviseExercises, loadExerciseSettings, loadWorkouts, saveExerciseSettings, saveWorkout, type StoredWorkout } from "../src/weekly-report";
import { FakeKV } from "./helpers";

const TODAY = "2026-12-25";
const CURL = "ダンベルハンマーカール"; // 10 to 15 reps
const dates = ["2026-12-14", "2026-12-18", "2026-12-22"];

async function store(reps: number[], kg: number | null = 15, extra: Partial<StoredWorkout> = {}, exercise = CURL) {
	const kv = new FakeKV().asKV();
	for (const [i, date] of dates.entries()) {
		const sets = reps.map((r) => ({ reps: r, weightKg: kg, durationSec: 40, restSec: 90 }));
		await saveWorkout(kv, { activityId: String(i + 1), date, name: "二頭筋", exercises: [{ exercise, category: null, sets }], ...extra } as StoredWorkout);
	}
	return kv;
}
const action = async (kv: KVNamespace, today: string) => adviseExercises(await loadWorkouts(kv, "2026-11-01"), await loadExerciseSettings(kv), today)[0]!.action;

describe("questions about exercises", () => {
	it("asks nothing while the weight stays, rest-pause included", async () => {
		expect(await pendingQuestions(await store([12, 10, 10]), TODAY)).toEqual([]);
	});

	it("asks once per weight whether to raise or to hold", async () => {
		const kv = await store([15, 15, 15]);
		const [q] = await pendingQuestions(kv, TODAY);
		expect(q).toMatchObject({ exercise: CURL, kind: "hd", options: [{ label: "上げる", value: "0" }, { label: "4週間据え置く", value: "1" }] });
		expect(q!.text).toContain("16kgに上げますか");
		await applyAnswer(kv, TODAY, CURL, "hd", "0");
		expect(await pendingQuestions(kv, TODAY)).toEqual([]);
		expect(await action(kv, TODAY)).toBe("increase");
	});

	it("a hold stops the weight-up for four weeks and then asks again", async () => {
		const kv = await store([15, 15, 15]);
		await applyAnswer(kv, TODAY, CURL, "hd", "1");
		expect((await loadExerciseSettings(kv))[CURL]).toEqual({ holdUntil: "2027-01-22" });
		expect(await action(kv, TODAY)).toBe("hold_weight");
		expect(await pendingQuestions(kv, TODAY)).toEqual([]);
		await saveWorkout(kv, { activityId: "9", date: "2027-01-23", name: "二頭筋", exercises: [{ exercise: CURL, category: null, sets: [15, 15, 15].map((r) => ({ reps: r, weightKg: 15, durationSec: 40, restSec: 90 })) }] } as StoredWorkout);
		const [q] = await pendingQuestions(kv, "2027-01-23");
		expect(q!.text).toContain("据え置き期間が終わりました");
		expect(q!.options[1]!.label).toBe("もう4週間据え置く");
	});

	it("a machine without a weight table is asked about its limit only, not twice", async () => {
		const kv = await store([15, 15, 15], 40, { venue: "gym" } as never, "トルソーマシンカール");
		expect((await pendingQuestions(kv, TODAY)).map((q) => q.kind)).toEqual(["mx"]);
		await applyAnswer(kv, TODAY, "トルソーマシンカール", "mx", "0");
		expect(await pendingQuestions(kv, TODAY)).toEqual([]);
	});

	it("an old rest-pause button changes nothing", async () => {
		const kv = await store([15, 15, 15]);
		await saveExerciseSettings(kv, { [CURL]: { repMax: 15, repMin: 8 } });
		expect(await applyAnswer(kv, TODAY, CURL, "rp", "1")).toBeNull();
		expect(await loadExerciseSettings(kv)).toEqual({ [CURL]: { repMax: 15, repMin: 8 } });
	});
});
