import type {
  FileRef,
  WorkflowDetail,
  WorkflowIntake,
  WorkflowRunStarted,
  WorkflowSummary,
} from "@legallabs/contracts";
import { request, send } from "../http.js";

export type InputValue = string | string[] | FileRef[];

const w = (id: string) => `/workflows/${encodeURIComponent(id)}`;

export const workflowApi = {
  list: async () => (await request<{ workflows: WorkflowSummary[] }>("/workflows")).workflows,
  get: (id: string) => request<WorkflowDetail>(w(id)),
  intake: (id: string) => request<WorkflowIntake>(`${w(id)}/intake-form`),
  run: (id: string, body: { inputs: Record<string, InputValue>; matter_id?: string }) =>
    send<WorkflowRunStarted>("POST", `${w(id)}/run`, body),
};
