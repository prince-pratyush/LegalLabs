import type { AdminAuditEvent } from "@legallabs/contracts";
import { ApiError, FALLBACK } from "../api.js";
import { request } from "../http.js";

export interface AuditFilters {
  action: string;
  actorId: string;
  objectType: string;
  objectId: string;
  /** Calendar days, as the date inputs give them. */
  from: string;
  to: string;
}

export const NO_FILTERS: AuditFilters = {
  action: "",
  actorId: "",
  objectType: "",
  objectId: "",
  from: "",
  to: "",
};

/** The start of a local day, `after` days on. */
const dayStart = (day: string, after = 0) => {
  const at = new Date(`${day}T00:00:00`);
  at.setDate(at.getDate() + after);
  return at.toISOString();
};

/** The query the list and the export share, so the file holds what is on screen. */
export function auditQuery(filters: AuditFilters, cursor?: string): string {
  const params = new URLSearchParams();
  const set = (key: string, value: string) => value.trim() && params.set(key, value.trim());
  set("filter[action]", filters.action);
  set("filter[actor_id]", filters.actorId);
  set("filter[object_type]", filters.objectType);
  set("filter[object_id]", filters.objectId);
  if (filters.from) params.set("from", dayStart(filters.from));
  // "To" includes the whole of that day.
  if (filters.to) params.set("to", dayStart(filters.to, 1));
  if (cursor) params.set("cursor", cursor);
  const text = params.toString();
  return text ? `?${text}` : "";
}

export const auditApi = {
  events: (filters: AuditFilters, cursor?: string) =>
    request<{ events: AdminAuditEvent[]; next_cursor: string | null }>(
      `/audit/events${auditQuery(filters, cursor)}`,
    ),
  /** Fetched rather than linked to, so a refusal is shown instead of saved as the file. */
  exportCsv: async (filters: AuditFilters) => {
    const res = await fetch(`/api/v1/audit/events/export.csv${auditQuery(filters)}`, {
      credentials: "same-origin",
    });
    if (res.ok) return res.blob();
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    throw new ApiError(
      res.status,
      String(body?.code ?? "UNKNOWN"),
      typeof body?.message === "string" ? body.message : FALLBACK,
    );
  },
};
