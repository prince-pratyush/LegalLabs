// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "./App.js";
import { at, RUN_ID, SCOPE, serve, signedIn, THREAD_ID, thread } from "./testing.js";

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
  notice_md: null,
};

const routes = (required: boolean) => ({
  ...signedIn,
  "GET /api/v1/admin/matters/options": (): [number, unknown] => [
    200,
    { require_for_queries: required },
  ],
  "GET /api/v1/matters?scope=picker": (): [number, unknown] => [200, { items: [MATTER] }],
  "GET /api/v1/scope-options?matter_id=matter-1": (): [number, unknown] => [
    200,
    { ...SCOPE, vaults: [{ id: "vault-1", name: "Leases", file_count: 3 }] },
  ],
  "POST /api/v1/threads": (): [number, unknown] => [
    202,
    { thread_id: THREAD_ID, message_id: "m1", run_id: RUN_ID },
  ],
  [`GET /api/v1/threads/${THREAD_ID}`]: (): [number, unknown] => [200, { thread: thread() }],
});

describe("a matter in the composer", () => {
  it("is asked for when the workspace requires it, and sent with the question", async () => {
    const sent = serve(routes(true));
    render(<App />);
    const select = await screen.findByLabelText("Matter");
    expect(screen.getByText("Choose a matter to ask in.")).toBeTruthy();

    fireEvent.change(select, { target: { value: MATTER.id } });
    expect(await screen.findByRole("button", { name: /Work in: M-1/ })).toBeTruthy();
    const box = screen.getByRole("textbox", { name: "Ask a question" });
    fireEvent.change(box, { target: { value: "Cap in @Lea", selectionStart: 11 } });
    // The vaults offered are the chosen matter's.
    await screen.findByRole("option", { name: /Leases/ });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect((box as HTMLTextAreaElement).value).toBe("Cap in @Leases "));
    fireEvent.change(box, { target: { value: "Cap in @Leases now?", selectionStart: 19 } });
    fireEvent.keyDown(box, { key: "Enter" });

    await waitFor(() => expect(window.location.hash).toBe(`#/t/${THREAD_ID}`));
    expect(sent.find((c) => c.route === "POST /api/v1/threads")?.body).toMatchObject({
      matter_id: MATTER.id,
    });
  });

  it("is optional otherwise, and chosen from the Work in button", async () => {
    serve(routes(false));
    render(<App />);
    const button = await screen.findByRole("button", { name: /Work in: No matter/ });
    expect(screen.queryByLabelText("Matter")).toBeNull();
    fireEvent.click(button);
    expect(await screen.findByLabelText("Matter")).toBeTruthy();
  });
});
