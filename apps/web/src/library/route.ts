export type LibraryTab = "prompts" | "templates" | "playbooks" | "workflows";

const TABS: readonly LibraryTab[] = ["prompts", "templates", "playbooks", "workflows"];

export interface LibraryRoute {
  tab: LibraryTab;
  workflowId?: string;
  runId?: string;
}

/** `#/library/<tab>`, and a workflow or one of its runs under the workflows tab. */
export function parseLibraryRoute(hash: string): LibraryRoute | null {
  const [page, tab, workflowId, runs, runId] = hash.replace(/^#\/?/, "").split("/");
  if (page !== "library") return null;
  if (!TABS.includes(tab as LibraryTab)) return { tab: "prompts" };
  if (tab !== "workflows" || !workflowId) return { tab: tab as LibraryTab };
  return {
    tab,
    workflowId: decodeURIComponent(workflowId),
    ...(runs === "runs" && runId ? { runId: decodeURIComponent(runId) } : {}),
  };
}

export const libraryHash = (tab: LibraryTab = "prompts", workflowId?: string, runId?: string) => {
  const base = `#/library/${tab}`;
  if (!workflowId) return base;
  const one = `${base}/${encodeURIComponent(workflowId)}`;
  return runId ? `${one}/runs/${encodeURIComponent(runId)}` : one;
};
