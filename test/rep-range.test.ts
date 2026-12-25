import { describe, expect, it } from "vitest";
import { defaultRepRange, loadExerciseSettings, resetRepRangesOnce, saveExerciseSettings } from "../src/weekly-report";
import { FakeKV } from "./helpers";

describe("recommended rep ranges", () => {
	it.each([
		["インクライン・ダンベル・バイセプス・カール", 8, 12],
		["ダンベルハンマーカール", 8, 12],
		["シーテッド・リバース・ダンベル・カール", 12, 20],
		["ダンベル・ライイング・トライセプスエクステンション", 8, 12],
		["ライイング・ダンベル・プルオーバー・トゥ・エクステンション", 10, 15],
		["ダンベル・サイドレイズ", 10, 15],
		["リーニング・ダンベル・サイドレイズ", 10, 15],
		["インクライン・ダンベルフライ", 10, 15],
		["インクライン・ダンベル・ベンチプレス", 6, 10],
		["ダンベル・ベンチプレス", 6, 10],
		["ダンベル・ショルダープレス", 6, 10],
		["ダンベルロー", 6, 10],
		["チェストサポーテッドダンベルロー", 6, 10],
		["プルアップ", 6, 10],
		["インクラインディップス", 6, 10],
		["スレッドチェストプレス", 6, 10],
		["ローイングマシン", 6, 10],
		["レッグプレス", 6, 10],
		["加重レッグカール", 10, 15],
		["加重レッグエクステンション", 10, 15],
		["加重シーテッドカーフレイズ", 15, 25],
		["ウェイト・クランチ", 10, 15],
		["インクライン・リバース・クランチ", 15, 25],
		["ロシアンツイスト", 10, 15],
		["加重サイドベンド", 10, 15],
		["ダンベルチョップ", 10, 15],
	])("%s: %i to %i", (name, min, max) => {
		expect(defaultRepRange(name)).toEqual([min, max]);
	});

	it("saved ranges are put back once, and everything else is kept", async () => {
		const kv = new FakeKV();
		await saveExerciseSettings(kv.asKV(), { a: { repMin: 5, repMax: 9, holdUntil: "2027-01-10" }, b: { maxWeightKg: 40, straightSince: "2026-12-25" }, c: { repMin: 8, repMax: 20 } });
		expect(await resetRepRangesOnce(kv.asKV())).toBe(2);
		expect(await loadExerciseSettings(kv.asKV())).toEqual({ a: { holdUntil: "2027-01-10" }, b: { maxWeightKg: 40, straightSince: "2026-12-25" }, c: {} });
		expect(JSON.parse(kv.store.get("exercise:ranges-reset")!)).toEqual({ a: { repMin: 5, repMax: 9 }, c: { repMin: 8, repMax: 20 } });
		// a range chosen later is the person's own: it stays
		await saveExerciseSettings(kv.asKV(), { a: { repMin: 6, repMax: 8 } });
		expect(await resetRepRangesOnce(kv.asKV())).toBeNull();
		expect((await loadExerciseSettings(kv.asKV())).a).toEqual({ repMin: 6, repMax: 8 });
	});
});
