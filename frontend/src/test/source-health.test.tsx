import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { AppHealth, SourceHealth } from "../api/types";
import { RadarView } from "../views/RadarView";

function renderHealth(statuses: SourceHealth["status"][]) {
  const sources: SourceHealth["source"][] = ["phoenix", "jupiter", "polymarket", "binance"];
  const health: AppHealth = {
    status: "ok", mode: "live", as_of: "2000-01-01T00:00:00Z",
    sources: statuses.map((status, index) => ({
      source: sources[index], status, last_received_at: null, last_source_at: null, detail: "Example status",
    })),
  };
  return renderToStaticMarkup(<RadarView health={health} active={false} />);
}

it("counts zero healthy sources when all adapters are disabled", () => {
  expect(renderHealth(["not_started", "not_started", "not_started", "not_started"])).toContain(">0/4<");
});

it("counts only healthy sources and preserves each source status", () => {
  const html = renderHealth(["healthy", "degraded", "offline", "not_started"]);
  expect(html).toContain(">1/4<");
  for (const status of ["Healthy", "Degraded", "Offline", "Not started"]) {
    expect(html).toContain(">" + status + "<");
  }
});
