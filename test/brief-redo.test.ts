import { describe, expect, it } from "vitest";
import { generateBrief, loadBriefError, redoAllowed, redoRecord, REDO_GAP_MS } from "../src/coach";
import { FakeKV } from "./helpers";

const T = 1_800_000_000_000;

describe("writing today's word again", () => {
	it("allows the first try and keeps 30 minutes between tries", () => {
		expect(redoAllowed(null, T)).toBe(true);
		const started = redoRecord(null, T);
		expect(redoAllowed(started, T + REDO_GAP_MS - 1)).toBe(false);
		expect(redoAllowed(started, T + REDO_GAP_MS + 1)).toBe(true);
	});

	it("a failed try does not use up one of the 3 written ones", () => {
		let raw: string | null = null;
		for (let i = 0; i < 5; i++) raw = redoRecord(raw, T + i * 2 * REDO_GAP_MS, false);
		expect(redoAllowed(raw, T + 20 * REDO_GAP_MS)).toBe(true);
	});

	it("stops after 3 written words, or after 8 failed tries", () => {
		let ok: string | null = null;
		for (let i = 0; i < 3; i++) ok = redoRecord(ok, T + i, true);
		expect(redoAllowed(ok, T + 100 * REDO_GAP_MS)).toBe(false);
		let bad: string | null = null;
		for (let i = 0; i < 8; i++) bad = redoRecord(bad, T + i, false);
		expect(redoAllowed(bad, T + 100 * REDO_GAP_MS)).toBe(false);
	});

	it("reads the old record format (count|time)", () => {
		expect(redoAllowed(`2|${T}`, T + REDO_GAP_MS + 1)).toBe(true);
		expect(redoAllowed(`3|${T}`, T + REDO_GAP_MS + 1)).toBe(false);
	});
});

describe("why the word could not be written", () => {
	const ctx = { date: "2026-12-26", condition: { date: "2026-12-26", sleepScore: 85, bodyBatteryWake: 87, hrv: 59 } } as never;

	it("keeps the reason of a failed try, and clears it when the next one works", async () => {
		const kv = new FakeKV();
		const failing = async () => {
			throw new Error("Gemini HTTP 429");
		};
		expect(await generateBrief({} as never, kv.asKV() as never, ctx, failing as never)).toBeNull();
		expect(await loadBriefError(kv.asKV() as never, "2026-12-26")).toBe("Gemini HTTP 429");
		const working = async () => ({ text: "今日は軽めに。", provider: "gemini" });
		expect(await generateBrief({} as never, kv.asKV() as never, ctx, working as never)).toBe("今日は軽めに。");
		expect(await loadBriefError(kv.asKV() as never, "2026-12-26")).toBeNull();
	});

	it("an empty answer is a failure with a reason", async () => {
		const kv = new FakeKV();
		const empty = async () => ({ text: "  ", provider: "gemini" });
		expect(await generateBrief({} as never, kv.asKV() as never, ctx, empty as never)).toBeNull();
		expect(await loadBriefError(kv.asKV() as never, "2026-12-26")).toBe("AIの答えが空でした");
	});
});
