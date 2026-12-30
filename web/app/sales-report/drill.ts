import type { ReportBy, ReportSalesQuery } from "../../lib/bridge";

// A breakdown row drills into its item breakdown only for agent/customer. Keys arrive as the
// bridge sends them — agent keys are NUMBERS, customer keys are strings — so normalize before
// comparing. The "no agent" bucket (agentId 0) is NOT drillable: the bridge rejects
// scope=agent&agent=0 with 400.
export function canDrillRow(by: ReportBy, key: string | number): boolean {
  if (by === "agent") return Number(key) > 0;
  if (by === "customer") return key != null && String(key) !== "";
  return false;
}

// Pure builder for the drill-down /reports/sales query. MUST mirror the bridge's
// parseReportParams: a scoped filter needs scope=agent|account together with its id —
// scope=all + agent/account is rejected (400), and scope=agent + agent=0 is rejected (400).
// Caller must gate with canDrillRow() first; passing agent 0 here is a programming error.
export function drillQuery(by: ReportBy, key: string | number, period: { from: string; to: string }): ReportSalesQuery {
  const base = { from: period.from, to: period.to, by: "item" as const };
  if (by === "agent") return { ...base, scope: "agent", agent: Number(key) };
  return { ...base, scope: "account", account: String(key) };
}
