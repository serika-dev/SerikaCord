import { describe, expect, test } from "bun:test";
import { parseStatusPage } from "../src/lib/statusPage";

const NOW = Date.parse("2026-11-18T12:00:00Z");

// Resources: 1 = serika.moe (SerikaMoe section), 2 = serika.chat, 3 = api.serika.chat (SerikaCord).
type Statuses = { moe?: string; chat?: string; api?: string };

function page(
  statuses: Statuses = {},
  reports: Array<Record<string, unknown>> = [],
  aggregate = "operational",
) {
  const res = (id: number, section: number, name: string, status = "operational") => ({
    id: String(id),
    type: "status_page_resource",
    attributes: { status_page_section_id: section, public_name: name, status },
  });
  return {
    data: { id: "1", type: "status_page", attributes: { aggregate_state: aggregate } },
    included: [
      { id: "10", type: "status_page_section", attributes: { name: "SerikaMoe" } },
      { id: "20", type: "status_page_section", attributes: { name: "SerikaCord" } },
      res(1, 10, "serika.moe", statuses.moe),
      res(2, 20, "serika.chat", statuses.chat),
      res(3, 20, "api.serika.chat", statuses.api),
      ...reports.map((attributes, i) => ({ id: `r${i}`, type: "status_report", attributes })),
    ],
  };
}

const hit = (id: number, status: string) => ({ status_page_resource_id: String(id), status });

describe("parseStatusPage", () => {
  test("operational → null", () => {
    expect(parseStatusPage(page(), NOW)).toBeNull();
  });

  test("garbage → null", () => {
    expect(parseStatusPage(null, NOW)).toBeNull();
    expect(parseStatusPage("<html>", NOW)).toBeNull();
    expect(parseStatusPage({ data: {} }, NOW)).toBeNull();
  });

  test("another product down → null even though the page aggregate is not operational", () => {
    expect(parseStatusPage(page({ moe: "downtime" }, [], "downtime"), NOW)).toBeNull();
    const moeReport = { title: "Moe down", starts_at: "2026-11-18T11:00:00Z", ends_at: null, affected_resources: [hit(1, "downtime")] };
    expect(parseStatusPage(page({ moe: "downtime" }, [moeReport], "downtime"), NOW)).toBeNull();
  });

  test("never-closed report whose resources are resolved is ignored", () => {
    const stale = {
      title: "Global CDN Outage",
      starts_at: "2026-11-15T12:16:21Z",
      ends_at: null,
      aggregate_state: "resolved",
      affected_resources: [hit(1, "resolved"), hit(2, "resolved")],
    };
    expect(parseStatusPage(page({}, [stale]), NOW)).toBeNull();
    // ...even when another product then goes down.
    expect(parseStatusPage(page({ moe: "degraded" }, [stale], "degraded"), NOW)).toBeNull();
    // ...and its title isn't reused when SerikaCord itself has an unrelated blip.
    expect(parseStatusPage(page({ chat: "degraded" }, [stale]), NOW)).toEqual({ level: "degraded", title: null });
  });

  test("open report affecting SerikaCord uses its title and level", () => {
    const res = parseStatusPage(
      page({}, [{ title: "Global CDN Outage", starts_at: "2026-11-15T12:16:21Z", ends_at: null, affected_resources: [hit(1, "degraded"), hit(2, "degraded")] }]),
      NOW,
    );
    expect(res).toEqual({ level: "degraded", title: "Global CDN Outage" });
  });

  test("worst SerikaCord resource wins", () => {
    expect(parseStatusPage(page({ chat: "maintenance", api: "downtime" }), NOW)).toEqual({ level: "downtime", title: null });
  });

  test("ignores resolved, future and other-product reports, picks the newest open one", () => {
    const res = parseStatusPage(
      page({ api: "downtime" }, [
        { title: "Old", starts_at: "2026-11-01T00:00:00Z", ends_at: "2026-11-02T00:00:00Z", affected_resources: [hit(3, "downtime")] },
        { title: "Upcoming", starts_at: "2026-11-20T00:00:00Z", ends_at: null, affected_resources: [hit(3, "maintenance")] },
        { title: "Moe newer", starts_at: "2026-11-18T11:30:00Z", ends_at: null, affected_resources: [hit(1, "downtime")] },
        { title: "Earlier open", starts_at: "2026-11-17T00:00:00Z", ends_at: null, affected_resources: [hit(2, "degraded")] },
        { title: "API down", starts_at: "2026-11-18T11:00:00Z", ends_at: null, affected_resources: [hit(3, "downtime")] },
      ]),
      NOW,
    );
    expect(res).toEqual({ level: "downtime", title: "API down" });
  });

  test("no SerikaCord section → null", () => {
    const p = page({ moe: "downtime" });
    p.included = p.included.filter((i) => !(i.type === "status_page_section" && i.id === "20"));
    expect(parseStatusPage(p, NOW)).toBeNull();
  });
});
