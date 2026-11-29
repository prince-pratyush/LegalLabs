import {
  createGateway,
  type Gateway,
  type GatewayOptions,
  type OwnModel,
  type OwnProviders,
  ownProviders,
  type Routing,
  type TaskClass,
  type WorkspaceModels,
} from "@legallabs/model-gateway";
import type pg from "pg";
import { asWorker } from "../db.js";
import { endpointFetch } from "./endpoint-fetch.js";
import type { SecretBox } from "./secrets.js";
import { type StoredSettings, workspaceRule } from "./settings.js";

type Keys = {
  /** Opens stored keys; without it a model that has its own key can't be used. */
  secrets?: SecretBox;
  own: OwnProviders;
};

// Assumed when an endpoint's window wasn't recorded.
const ENDPOINT_WINDOW = 4_096;

async function readKey(pool: pg.Pool, keys: Keys, workspace: string, ref: string) {
  const sealed = await asWorker(
    pool,
    async (db) =>
      (await db.query<{ s: Buffer | null }>("select admin.read_secret($1, $2) s", [workspace, ref]))
        .rows[0]?.s,
  );
  if (!sealed || !keys.secrets) throw new Error("the stored model key can't be opened");
  return keys.secrets.open(sealed);
}

/** The models a workspace reaches itself: its endpoints, and models it gave its own key. */
function ownModels(
  pool: pg.Pool,
  keys: Keys,
  workspace: string,
  stored: StoredSettings,
  taskClass: TaskClass,
): OwnModel[] {
  return stored.models.flatMap((m): OwnModel[] => {
    const id = `${m.provider}/${m.model}`;
    const ref = m.byok_secret_ref;
    if (m.provider === "local") {
      const url = m.endpoint_url;
      if (!url || !m.capabilities.includes("chat")) return [];
      return [
        {
          id,
          extra: {
            context_window: m.context_window ?? ENDPOINT_WINDOW,
            first: m.task_class_default.includes(taskClass),
          },
          open: async () => {
            const key = ref ? await readKey(pool, keys, workspace, ref) : null;
            return keys.own.endpoint(url, key, endpointFetch);
          },
        },
      ];
    }
    // A key means nothing to some providers, which stay on the install's settings.
    if (!ref || !keys.own.keyed(m.provider, "unused")) return [];
    return [
      {
        id,
        // Never the install's key: the workspace asked to be billed on its own.
        open: async () => {
          const provider = keys.own.keyed(m.provider, await readKey(pool, keys, workspace, ref));
          if (!provider) throw new Error("no provider takes this key");
          return provider;
        },
      },
    ];
  });
}

async function readSettings(pool: pg.Pool, keys: Keys, routing: Routing): Promise<WorkspaceModels> {
  const stored = await asWorker(
    pool,
    async (db) =>
      (
        await db.query<{ s: StoredSettings | null }>("select admin.model_settings($1, $2) s", [
          routing.workspace,
          routing.user,
        ])
      ).rows[0]?.s,
  );
  // No answer is not the same as no settings: the gateway refuses.
  if (!stored) throw new Error("workspace not found");
  return {
    ...workspaceRule(stored, routing.user),
    own: (taskClass) => ownModels(pool, keys, routing.workspace, stored, taskClass),
  };
}

// A code or a class name only: a driver's message can quote stored values.
function codeOf(err: unknown): string {
  const { code, name } = (err ?? {}) as { code?: unknown; name?: unknown };
  const found = [code, name].find((v) => typeof v === "string" && /^\w{1,60}$/.test(v));
  return typeof found === "string" ? found : "unknown";
}

/**
 * The only way this app builds a gateway: every call it makes obeys the workspace's model
 * settings, read fresh each time, and uses the workspace's own keys and endpoints.
 */
export const createWorkspaceGateway = (
  pool: pg.Pool,
  {
    secrets,
    own,
    ...options
  }: Omit<GatewayOptions, "workspacePolicy"> & { secrets?: SecretBox; own?: OwnProviders },
): Gateway => {
  const keys: Keys = { own: own ?? ownProviders(process.env), ...(secrets ? { secrets } : {}) };
  return createGateway({
    ...options,
    workspacePolicy: (routing) =>
      readSettings(pool, keys, routing).catch((err: unknown) => {
        // The gateway only refuses, so the cause is noted here.
        console.error(
          `model settings read failed: workspace=${routing.workspace} code=${codeOf(err)}`,
        );
        throw err;
      }),
  });
};
