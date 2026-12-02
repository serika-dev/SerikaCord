/**
 * Better Stack status page (status.serika.dev) → one "is SerikaCord affected?"
 * summary for the site banner. Better Stack serves the page as JSON:API at
 * `/index.json`; `included` holds the sections, the monitored resources (each
 * with its own live `status`) and the status reports (incidents/maintenance).
 *
 * The page covers every Serika product, so the page-wide `aggregate_state` is
 * NOT used: only resources in the SerikaCord section, and reports that still
 * affect one of them, count. A report someone forgot to close (`ends_at` null)
 * is ignored once its resources are all marked resolved.
 */

export const STATUS_PAGE_URL = "https://status.serika.dev";
export const STATUS_PAGE_JSON = `${STATUS_PAGE_URL}/index.json`;

/** Status page section(s) that belong to this product. */
const SECTION_MATCH = /serika\s*cord/i;

export type StatusLevel = "degraded" | "downtime" | "maintenance";

export interface StatusIssue {
  level: StatusLevel;
  /** Title of the newest open status report affecting SerikaCord, when there is one. */
  title: string | null;
}

interface IncludedItem {
  id?: string | number;
  type?: string;
  attributes?: Record<string, unknown>;
}

const SEVERITY: Record<StatusLevel, number> = { maintenance: 1, degraded: 2, downtime: 3 };

function toLevel(state: unknown): StatusLevel | null {
  if (state === "degraded" || state === "downtime" || state === "maintenance") return state;
  return null;
}

function worse(a: StatusLevel | null, b: StatusLevel | null): StatusLevel | null {
  if (!a) return b;
  if (!b) return a;
  return SEVERITY[b] > SEVERITY[a] ? b : a;
}

/** Returns null when SerikaCord is operational or the payload is unusable. */
export function parseStatusPage(json: unknown, now: number = Date.now()): StatusIssue | null {
  if (!json || typeof json !== "object") return null;
  const root = json as { included?: unknown };
  const included = Array.isArray(root.included) ? (root.included as IncludedItem[]) : [];

  const sectionIds = new Set<string>();
  for (const item of included) {
    if (item?.type !== "status_page_section" || item.id == null) continue;
    const name = item.attributes?.name;
    if (typeof name === "string" && SECTION_MATCH.test(name)) sectionIds.add(String(item.id));
  }
  // No matching section (renamed/removed) → we can't tell what's ours; stay quiet
  // rather than flag other products' problems.
  if (sectionIds.size === 0) return null;

  const resourceIds = new Set<string>();
  let level: StatusLevel | null = null;
  for (const item of included) {
    if (item?.type !== "status_page_resource" || item.id == null || !item.attributes) continue;
    if (!sectionIds.has(String(item.attributes.status_page_section_id))) continue;
    resourceIds.add(String(item.id));
    level = worse(level, toLevel(item.attributes.status));
  }

  let title: string | null = null;
  let newest = -Infinity;
  for (const item of included) {
    if (item?.type !== "status_report" || !item.attributes) continue;
    const a = item.attributes;
    if (a.aggregate_state === "resolved") continue;
    const starts = typeof a.starts_at === "string" ? Date.parse(a.starts_at) : NaN;
    const ends = typeof a.ends_at === "string" ? Date.parse(a.ends_at) : NaN;
    // Open = started (or no start given) and not yet ended.
    if (Number.isFinite(starts) && starts > now) continue;
    if (Number.isFinite(ends) && ends <= now) continue;

    // Worst still-unresolved state this report puts on one of our resources.
    let reportLevel: StatusLevel | null = null;
    const affected = Array.isArray(a.affected_resources) ? a.affected_resources : [];
    for (const r of affected as Array<{ status_page_resource_id?: unknown; status?: unknown }>) {
      if (!r || !resourceIds.has(String(r.status_page_resource_id))) continue;
      reportLevel = worse(reportLevel, toLevel(r.status));
    }
    if (!reportLevel) continue;
    level = worse(level, reportLevel);

    if (typeof a.title !== "string" || !a.title.trim()) continue;
    const key = Number.isFinite(starts) ? starts : 0;
    if (key >= newest) {
      newest = key;
      title = a.title.trim();
    }
  }

  return level ? { level, title } : null;
}
