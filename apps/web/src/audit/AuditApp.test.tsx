import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { App } from "../App.js";
import { download } from "../download.js";
import { at, serve, signedIn } from "../testing.js";
import { AuditApp } from "./AuditApp.js";
import { auditHash, parseAuditRoute } from "./route.js";

vi.mock("../download.js", () => ({ download: vi.fn() }));

const ANA = "0190a000-0000-7000-8000-0000000000b1";
const OBJECT = "0190a000-0000-7000-8000-0000000000c1";

const event = (over: object = {}) => ({
  seq: 2,
  at: "2026-11-20T10:00:00.000Z",
  actor_type: "user",
  actor_id: ANA,
  actor_email: "ana@acme.test",
  action: "vault.created",
  object_type: "vault",
  object_id: OBJECT,
  details: { files: 3 },
  ip: "203.0.113.9",
  ...over,
});
const SYSTEM = event({
  seq: 1,
  actor_type: "system",
  actor_id: null,
  actor_email: null,
  action: "retention.sweep",
  object_type: null,
  object_id: null,
  details: {},
  ip: null,
});

type Reply = () => [number, unknown];
const page =
  (events: object[], next_cursor: string | null = null): Reply =>
  () => [200, { events, next_cursor }];

const show = () => render(<AuditApp onLeave={() => {}} />);
const rows = async () => within(await screen.findByRole("table", { name: "Audit events" }));

describe("audit route", () => {
  it("is #/admin/audit and nothing else", () => {
    expect(parseAuditRoute(auditHash())).toBe(true);
    expect(parseAuditRoute("#/admin/users")).toBe(false);
  });

  it("opens from the address", async () => {
    serve({ ...signedIn, "GET /api/v1/audit/events": page([event()]) });
    at(auditHash());
    render(<App />);
    expect(await screen.findByRole("heading", { name: "Audit log" })).toBeTruthy();
  });
});

describe("the audit log", () => {
  it("lists events with who acted, and loads older ones", async () => {
    serve({
      "GET /api/v1/audit/events": page([event()], "2"),
      "GET /api/v1/audit/events?cursor=2": page([SYSTEM]),
    });
    show();
    const table = await rows();
    expect(table.getByText("ana@acme.test")).toBeTruthy();
    expect(table.getByText("vault.created")).toBeTruthy();
    expect(table.getByText('{"files":3}')).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Load older events" }));
    expect(await table.findByText("retention.sweep")).toBeTruthy();
    expect(table.getByText("System")).toBeTruthy();
    expect(table.getByText("vault.created")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Load older events" })).toBeNull();
  });

  it("filters by action, actor, object and dates, and exports the same", async () => {
    const query = new URLSearchParams({
      "filter[action]": "vault.created",
      "filter[actor_id]": ANA,
      "filter[object_type]": "vault",
      "filter[object_id]": OBJECT,
      from: new Date("2026-11-18T00:00:00").toISOString(),
      to: new Date("2026-11-21T00:00:00").toISOString(),
    });
    const sent = serve({
      "GET /api/v1/audit/events": page([event()]),
      [`GET /api/v1/audit/events?${query}`]: page([]),
      [`GET /api/v1/audit/events/export.csv?${query}`]: () => [
        200,
        new Blob(["seq"], { type: "text/csv" }),
      ],
    });
    show();
    // Clicking who acted filters to them, as nobody knows an id by heart.
    fireEvent.click(await screen.findByRole("button", { name: "ana@acme.test" }));
    fireEvent.change(screen.getByLabelText("Action"), { target: { value: "vault.created" } });
    fireEvent.change(screen.getByLabelText("Object type"), { target: { value: "vault" } });
    fireEvent.change(screen.getByLabelText("Object ID"), { target: { value: OBJECT } });
    fireEvent.change(screen.getByLabelText("From"), { target: { value: "2026-11-18" } });
    fireEvent.change(screen.getByLabelText("To"), { target: { value: "2026-11-20" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply filters" }));
    expect(await screen.findByText("No events match.")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Export CSV" }));
    await waitFor(() => expect(download).toHaveBeenCalled());
    expect(vi.mocked(download).mock.calls[0]?.[1]).toBe("audit-events.csv");
    expect(sent.at(-1)?.route).toBe(`GET /api/v1/audit/events/export.csv?${query}`);
  });

  it("says why an export is too large", async () => {
    serve({
      "GET /api/v1/audit/events": page([event()]),
      "GET /api/v1/audit/events/export.csv": () => [
        422,
        { code: "EXPORT_TOO_LARGE", message: "That is more than 20,000 events. Narrow the range." },
      ],
    });
    show();
    await rows();
    fireEvent.click(screen.getByRole("button", { name: "Export CSV" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Narrow the range.");
  });

  it("shows the server's refusal to someone without the permission", async () => {
    serve({
      "GET /api/v1/audit/events": () => [
        403,
        { code: "FORBIDDEN", message: "You don't have access to the audit log." },
      ],
    });
    show();
    expect((await screen.findByRole("alert")).textContent).toBe(
      "You don't have access to the audit log.",
    );
  });
});
