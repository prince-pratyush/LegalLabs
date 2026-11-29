import type { InputBlock, WorkflowSummary } from "@legallabs/contracts";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { App } from "../App.js";
import { at, DOC, FakeSource, type Handler, RUN_ID, serve, THREAD_ID } from "../testing.js";

const ID = "0190a000-0000-7000-8000-0000000000f1";
const BLOCKED = "0190a000-0000-7000-8000-0000000000f2";
const PLAYBOOK = "0190a000-0000-7000-8000-0000000000f3";
const MATTER = "0190a000-0000-7000-8000-0000000000f4";

const workflow = (over: Partial<WorkflowSummary> = {}): WorkflowSummary => ({
  id: ID,
  title: "Summarise a contract",
  description: "A short summary.",
  practice_areas: [],
  tags: [],
  status: "live",
  catalogue: false,
  catalogue_key: null,
  category: null,
  owner_id: "u",
  live_version_id: "v1",
  draft_version_id: null,
  my_access: "full",
  created_at: "2026-11-01T00:00:00.000Z",
  updated_at: "2026-11-02T00:00:00.000Z",
  unconnected: [],
  ...over,
});

const TIMELINE = workflow({
  id: BLOCKED,
  title: "Extract a timeline",
  catalogue: true,
  my_access: "view",
  unconnected: ["review_tables"],
});

const INPUTS: InputBlock[] = [
  {
    type: "user_input.file",
    id: "f",
    label: "Contracts",
    prompt: "The contracts to read",
    min: 1,
    max: 5,
    optional: false,
  },
  {
    type: "user_input.text",
    id: "t",
    label: "Focus",
    prompt: "What matters most?",
    multiline: false,
    max_chars: 200,
    optional: false,
  },
  {
    type: "user_input.select",
    id: "s",
    label: "Side",
    prompt: "Who do you act for?",
    options: [
      { id: "buyer", label: "Buyer" },
      { id: "seller", label: "Seller" },
    ],
    multiple: false,
    optional: false,
  },
];

const base: Record<string, Handler> = {
  "GET /auth/session": () => [200, { user_id: "u", workspace_id: "w" }],
  "GET /api/v1/library/abilities": () => [200, { manage: false, draft: true }],
  "GET /api/v1/library/prompts": () => [200, { prompts: [] }],
  "GET /api/v1/library/templates": () => [200, { templates: [] }],
  "GET /api/v1/workflows": () => [200, { workflows: [workflow(), TIMELINE] }],
  [`GET /api/v1/workflows/${ID}`]: () => [200, workflow()],
  [`GET /api/v1/workflows/${ID}/intake-form`]: () => [200, { inputs: INPUTS }],
  [`GET /api/v1/workflows/${BLOCKED}`]: () => [200, TIMELINE],
  [`GET /api/v1/workflows/${BLOCKED}/intake-form`]: () => [200, { inputs: [] }],
  "GET /api/v1/documents": () => [
    200,
    { documents: [{ id: DOC, name: "msa.pdf", status: "indexed" }] },
  ],
  "GET /api/v1/vaults": () => [200, { vaults: [] }],
  "GET /api/v1/admin/matters/options": () => [200, { require_for_queries: true }],
  "GET /api/v1/matters?scope=picker": () => [
    200,
    { items: [{ id: MATTER, display: "AC-1", matter_name: "Acme", acknowledged: true }] },
  ],
  [`GET /api/v1/runs/${RUN_ID}`]: () => [
    200,
    {
      run: {
        id: RUN_ID,
        kind: "workflow",
        status: "running",
        thread_id: THREAD_ID,
        question_id: "q",
        message_id: null,
        coverage: null,
        plan: null,
        model: null,
        cost_usd: 0,
      },
    },
  ],
};

describe("Library playbooks", () => {
  it("lists playbooks and opens the playbook screen", async () => {
    serve({
      ...base,
      "GET /api/v1/playbooks?": () => [
        200,
        {
          playbooks: [
            {
              id: PLAYBOOK,
              name: "NDA playbook",
              contract_type: "NDA",
              status: "published",
              rule_count: 4,
              updated_at: "2026-11-02T00:00:00.000Z",
            },
          ],
        },
      ],
    });
    at("#/library/playbooks");
    render(<App />);
    const list = await screen.findByRole("list", { name: "Playbooks" });
    expect(within(list).getByText("NDA · 4 rules")).toBeTruthy();
    fireEvent.click(within(list).getByRole("button", { name: "Open: NDA playbook" }));
    expect(window.location.hash).toBe(`#/playbooks/${PLAYBOOK}`);
  });
});

describe("Library workflows", () => {
  it("says which workflows can't finish here and won't start them", async () => {
    serve(base);
    at("#/library/workflows");
    render(<App />);
    const list = await screen.findByRole("list", { name: "Workflows" });
    expect(within(list).getByText("Can't finish here")).toBeTruthy();
    fireEvent.click(within(list).getByRole("button", { name: "Open: Extract a timeline" }));
    expect(
      await screen.findByText(/needs review tables, which isn't connected on this install/),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Run workflow" }).hasAttribute("disabled")).toBe(
      true,
    );
  });

  it("fills the intake form, asks for a matter and shows the run", {
    timeout: 20_000,
  }, async () => {
    const sent = serve({
      ...base,
      [`POST /api/v1/workflows/${ID}/run`]: () => [201, { run_id: RUN_ID, thread_id: THREAD_ID }],
    });
    at(`#/library/workflows/${ID}`);
    render(<App />);
    const start = await screen.findByRole("button", { name: "Run workflow" });
    fireEvent.click(await screen.findByRole("checkbox", { name: "msa.pdf" }));
    fireEvent.change(screen.getByLabelText("Focus"), { target: { value: "Liability" } });
    fireEvent.change(screen.getByLabelText("Side"), { target: { value: "buyer" } });
    // Everything is filled, but the workspace asks for a matter.
    expect(start.hasAttribute("disabled")).toBe(true);
    fireEvent.change(await screen.findByLabelText("Matter"), { target: { value: MATTER } });
    await waitFor(() => expect(start.hasAttribute("disabled")).toBe(false));
    fireEvent.click(start);

    await waitFor(() =>
      expect(window.location.hash).toBe(`#/library/workflows/${ID}/runs/${RUN_ID}`),
    );
    expect(sent.find((c) => c.route === `POST /api/v1/workflows/${ID}/run`)?.body).toEqual({
      inputs: {
        Contracts: [{ kind: "upload", ref: DOC }],
        Focus: "Liability",
        Side: "buyer",
      },
      matter_id: MATTER,
    });
    const thread = await screen.findByRole("link", { name: "Open thread" });
    expect(thread.getAttribute("href")).toBe(`#/t/${THREAD_ID}`);
    await waitFor(() => expect(FakeSource.all.some((s) => s.url.includes(RUN_ID))).toBe(true));
    FakeSource.all[0]?.emit("question", 1, {
      step_id: "step",
      question: {
        text: "Continue with all rows?",
        options: [],
        allow_text: true,
        allow_skip: false,
      },
    });
    expect(await screen.findByText("Continue with all rows?")).toBeTruthy();
  });
});
