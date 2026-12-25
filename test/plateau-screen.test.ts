import { describe, expect, it } from "vitest";
import { handleHome } from "../src/home";
import { saveWorkout, type StoredWorkout } from "../src/weekly-report";
import { FakeKV } from "./helpers";

const NOW = new Date("2026-12-25T03:00:00Z");
const CURL = "ダンベルハンマーカール";

/** The app screen after signing in with the password, for the given tab. */
async function screen(reps: number[][], tab: string): Promise<string> {
	const kv = new FakeKV().asKV();
	const dates = ["2026-11-23", "2026-12-01", "2026-12-08", "2026-12-15", "2026-12-22"].slice(-reps.length);
	for (const [i, r] of reps.entries()) {
		const sets = r.map((x) => ({ reps: x, weightKg: 15, durationSec: 40, restSec: 90 }));
		await saveWorkout(kv, { activityId: String(i + 1), date: dates[i]!, name: "二頭筋", exercises: [{ exercise: CURL, category: null, sets }] } as StoredWorkout);
	}
	const request = new Request(`https://example.com/report/home?tab=${tab}`, { method: "POST", body: new URLSearchParams({ password: "test-password" }) });
	const response = await handleHome(request, { MCP_ADMIN_PASSWORD: "test-password" } as never, kv, NOW);
	expect(response?.status).toBe(200);
	return response!.text();
}

describe("stalled exercise on the app screens", () => {
	it("shows one card on the home tab and the same step on the workout tab", async () => {
		const stalled = Array.from({ length: 5 }, () => [12, 9, 8]);
		const home = await screen(stalled, "home");
		expect(home).toContain('<span class="chip hold">次の一手</span>');
		expect(home).toContain("5回続けて伸びなし。次の一手：セット間の休憩を120秒");
		const plan = await screen(stalled, "plan");
		expect(plan).toContain("次の一手：セット間の休憩を120秒");
		expect(plan).toContain("次回の重量 <b>15kg</b>");
		expect(plan).toContain("時計の回数設定：<b>10回以上</b>");
		expect(plan).toContain("合格ラインです");
	});

	it("keeps the rep target next to the step for sets that always stop at the same number", async () => {
		const home = await screen(Array.from({ length: 4 }, () => [12, 12, 12]), "home");
		expect(home).toContain("毎回、全セット12回で止めています");
		expect(home).toContain("13・13・13回");
	});

	it("shows nothing while the reps go up", async () => {
		const rising = [[12, 8, 8], [12, 9, 8], [12, 9, 9], [12, 10, 9]];
		for (const tab of ["home", "plan"]) expect(await screen(rising, tab)).not.toContain("次の一手");
	});
});
