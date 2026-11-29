// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App.js";
import { sendVaultToComposer } from "./library/prefill.js";
import { at, RUN_ID, SCOPE, serve, signedIn, THREAD_ID, thread } from "./testing.js";

beforeEach(() => sessionStorage.clear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  at("#/");
});

const MATTER = {
  id: "matter-1",
  display: "M-1",
  matter_name: "Acme sale",
  acknowledged: true,
  notice_md: null as string | null,
};
const VAULTS = { ...SCOPE, vaults: [{ id: "vault-1", name: "Leases", file_count: 3 }] };

const routes = (matter = MATTER) => ({
  ...signedIn,
  "GET /api/v1/scope-options": (): [number, unknown] => [200, VAULTS],
  "GET /api/v1/scope-options?matter_id=matter-1": (): [number, unknown] => [200, VAULTS],
  "GET /api/v1/admin/matters/options": (): [number, unknown] => [
    200,
    { require_for_queries: false },
  ],
  "GET /api/v1/matters?scope=picker": (): [number, unknown] => [200, { items: [matter] }],
  "POST /api/v1/matters/matter-1/acknowledge": (): [number, unknown] => [
    200,
    { acknowledged_at: "2026-11-10T00:00:00.000Z", notice_version: 1 },
  ],
  "POST /api/v1/threads": (): [number, unknown] => [
    202,
    { thread_id: THREAD_ID, message_id: "m1", run_id: RUN_ID },
  ],
  [`GET /api/v1/threads/${THREAD_ID}`]: (): [number, unknown] => [200, { thread: thread() }],
});

const ask = () => {
  const box = screen.getByRole("textbox", { name: "Ask a question" });
  fireEvent.change(box, { target: { value: "What is the rent?", selectionStart: 17 } });
  fireEvent.keyDown(box, { key: "Enter" });
};

const app = () =>
  render(
    <StrictMode>
      <App />
    </StrictMode>,
  );

const posted = (sent: ReturnType<typeof serve>) =>
  sent.find((c) => c.route === "POST /api/v1/threads")?.body;

describe("a new thread from a vault", () => {
  it("has the vault picked and its matter chosen", async () => {
    const sent = serve(routes());
    sendVaultToComposer("vault-1", "matter-1");
    app();
    expect(await screen.findByRole("button", { name: /Work in: M-1/ })).toBeTruthy();
    expect(await screen.findByText("Leases")).toBeTruthy();
    ask();
    await waitFor(() => expect(posted(sent)).toBeTruthy());
    expect(posted(sent)).toMatchObject({
      matter_id: "matter-1",
      scope: { vault_ids: ["vault-1"] },
    });
  });

  it("waits for the matter's notice before picking the vault", async () => {
    const sent = serve(routes({ ...MATTER, acknowledged: false, notice_md: "Confidential." }));
    sendVaultToComposer("vault-1", "matter-1");
    app();
    expect(await screen.findByText(/Choose M-1 above/)).toBeTruthy();
    expect(screen.queryByText("Leases")).toBeNull();
    fireEvent.change(screen.getByLabelText("Matter"), { target: { value: "matter-1" } });
    fireEvent.click(await screen.findByRole("button", { name: "Acknowledge" }));
    expect(await screen.findByText("Leases")).toBeTruthy();
    ask();
    await waitFor(() => expect(posted(sent)).toBeTruthy());
    expect(posted(sent)).toMatchObject({
      matter_id: "matter-1",
      scope: { vault_ids: ["vault-1"] },
    });
  });

  it("leaves the vault out when its matter isn't one the person can work in", async () => {
    serve({ ...routes(), "GET /api/v1/matters?scope=picker": () => [200, { items: [] }] });
    sendVaultToComposer("vault-1", "matter-1");
    app();
    expect(await screen.findByText(/can't be asked about/)).toBeTruthy();
    expect(screen.queryByText("Leases")).toBeNull();
  });

  it("needs no matter for a vault without one", async () => {
    const sent = serve(routes());
    sendVaultToComposer("vault-1", null);
    app();
    expect(await screen.findByText("Leases")).toBeTruthy();
    ask();
    await waitFor(() => expect(posted(sent)).toBeTruthy());
    expect(posted(sent)).toMatchObject({ scope: { vault_ids: ["vault-1"] } });
    expect(posted(sent)).not.toHaveProperty("matter_id");
  });
});
