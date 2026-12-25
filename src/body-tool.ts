/**
 * get_body_composition: what the app has stored about the body, for the MCP client. Read-only: it only reads KV and never calls Tanita.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { bodyBaseline, loadHomeReadings, type KvLike } from "./body-baseline";
import { loadBodyComps } from "./bodycomp";

export async function fetchBodyComposition(kv: KvLike, range: { startDate: string; endDate: string }, today: string): Promise<Record<string, unknown>> {
  const [sheets, home] = await Promise.all([loadBodyComps(kv), loadHomeReadings(kv)]);
  if (!sheets.length && !home.length) return { message: "No body composition is stored yet: neither home scale readings nor high-accuracy measurements." };
  const inRange = home.filter((r) => r.date >= range.startDate && r.date <= range.endDate);
  const first = inRange[0];
  const latest = inRange[inRange.length - 1];
  return {
    units: { weight: "kg", bodyFat: "%", muscleMass: "kg" },
    note:
      "The home scale's body fat % reads differently from the high-accuracy scale, so never compare the two directly. " +
      "`current` is the latest home weight with body fat shifted to the high-accuracy scale (offsetPoints); muscle mass comes only from the high-accuracy sheet of hqDate.",
    current: bodyBaseline(sheets, home, today),
    homeScale: {
      ...range,
      days: inRange.length,
      latestDate: latest?.date ?? null,
      changeKg: first && latest ? Math.round((latest.weightKg - first.weightKg) * 100) / 100 : null,
      readings: inRange,
    },
    highAccuracy: sheets,
  };
}

type Run = (tool: string, body: () => Promise<unknown>) => Promise<CallToolResult>;
type Range = (startDate: string | undefined, endDate: string | undefined) => Promise<{ startDate: string; endDate: string; today: string }>;

export function registerBodyCompositionTool(server: McpServer, kv: () => KvLike, range: Range, run: Run): void {
  const date = (what: string) => z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD").describe(what).optional();
  server.registerTool(
    "get_body_composition",
    {
      title: "Get body composition (home scale and high-accuracy measurements)",
      description:
        "Body weight and body fat % from the person's Tanita home scale (one reading a day), and every high-accuracy body composition " +
        "measurement taken every few months (MC-780A: body fat, muscle mass by limb, visceral fat, basal metabolism). Use this, not get_weight, " +
        "for the person's weight: the Tanita readings are not in Garmin. The date range applies to the home scale only; defaults to the last 90 days.",
      inputSchema: { startDate: date("Range start (inclusive), YYYY-MM-DD. Defaults to 89 days before endDate."), endDate: date("Range end (inclusive), YYYY-MM-DD. Defaults to today.") },
      annotations: { title: "Get body composition", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ startDate, endDate }) =>
      run("get_body_composition", async () => {
        const { today, ...days } = await range(startDate, endDate);
        return fetchBodyComposition(kv(), days, today);
      }),
  );
}
