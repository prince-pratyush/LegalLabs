import { costUsd, type ProviderId, ROUTES, type Route, type TaskClass } from "./routes.js";

export type Message = { role: "system" | "user" | "assistant"; content: string };

export type Completion = {
  text: string;
  usage?: { input_tokens: number; output_tokens: number };
};

type ProviderRequest = {
  model: string;
  messages: readonly Message[];
  max_output: number;
  signal?: AbortSignal;
};

export type ModelProvider = {
  complete(request: ProviderRequest): Promise<Completion>;
  /** Optional: providers without it are streamed as one chunk. */
  stream?(request: ProviderRequest, onText: (delta: string) => void): Promise<Completion>;
};

export type Usage = { input_tokens: number; output_tokens: number; estimated: boolean };

export type Routing = { workspace: string; user: string | null };

/** A model reached with the workspace's own key or endpoint, never the install's. */
export type OwnModel = {
  /** "provider/model". */
  id: string;
  /** Set for a model the install doesn't list; `first` puts it ahead of the install's. */
  extra?: { context_window: number; first: boolean };
  /** Called only when the model is about to be used. Throwing counts as a failed attempt. */
  open(): Promise<ModelProvider>;
};

/** What a workspace's own settings leave usable, and what they bring themselves. */
export type WorkspaceModels = {
  permits(model: string): boolean;
  own?(task_class: TaskClass): readonly OwnModel[];
};

export type GatewayCall = {
  task_class: TaskClass;
  messages: readonly Message[];
  budget: { max_output: number; max_cost_usd: number };
  /** Whose settings apply. `user` is null only when no person is behind the call. */
  routing: Routing;
  trace: string;
  /** "provider/model" the user picked; tried first, others only as fallback. */
  model?: string;
  /**
   * What a policy forbids here, never tried, not even as fallback: "provider/model" ids,
   * "provider/*", "*" + "/model" for a model of any provider, or "*" for everything.
   */
  exclude?: readonly string[];
};

type Measured = { model: string; usage: Usage; cost_usd: number; latency_ms: number };

export type GatewayResult = Measured & {
  output: string;
  requested_model: string | null;
  fallback: boolean;
};

export type UsageRecord = Measured & { workspace: string; trace: string; task_class: TaskClass };

export type ModelInfo = {
  id: string;
  context_window: number;
  free: boolean;
  /** US dollars per million tokens, so callers can estimate a run before it starts. */
  price: { input: number; output: number };
};

export type Gateway = {
  call(request: GatewayCall, signal?: AbortSignal): Promise<GatewayResult>;
  /** A signal stops the model, so a cancelled answer stops costing. */
  stream(
    request: GatewayCall,
    onText: (delta: string) => void,
    signal?: AbortSignal,
  ): Promise<GatewayResult>;
  /** Models this install can actually use for a task, in routing order. */
  models(task_class: TaskClass): ModelInfo[];
  /** Those of them the workspace's settings permit for this person. */
  allowedModels(task_class: TaskClass, routing: Routing): Promise<ModelInfo[]>;
  /** The smallest window among usable models, so a prompt sized to it fits any of them. */
  contextTokens(task_class: TaskClass): number;
};

export type GatewayOptions = {
  providers: Partial<Record<ProviderId, ModelProvider>>;
  allowDemoModels?: boolean;
  /** Windows the install configured, such as a raised Ollama context length. */
  contextWindows?: Partial<Record<ProviderId, number>>;
  recordUsage: (record: UsageRecord) => Promise<void>;
  now?: () => number;
  /**
   * The workspace's model settings, read for every call. Throwing refuses the call. Left out only
   * where there is no workspace, such as the eval harness.
   */
  workspacePolicy?: (routing: Routing) => Promise<WorkspaceModels>;
};

export type GatewayErrorCode =
  | "NO_MODEL_AVAILABLE"
  | "BUDGET_EXCEEDED"
  | "ALL_MODELS_FAILED"
  | "MODEL_NOT_ALLOWED"
  | "STREAM_INTERRUPTED"
  | "NO_ALLOWED_MODEL"
  | "SETTINGS_UNAVAILABLE";

/** Refusals an administrator can act on, so their message is fit to show. */
const SHOWN: Partial<Record<GatewayErrorCode, string>> = {
  NO_ALLOWED_MODEL:
    "No model is allowed for this by the workspace's model settings and any matter policy. An administrator can change the settings under Models.",
  SETTINGS_UNAVAILABLE:
    "The workspace's model settings couldn't be read, so no model was used. Try again shortly.",
};

export class GatewayError extends Error {
  constructor(
    readonly code: GatewayErrorCode,
    readonly attempted: readonly string[],
  ) {
    super(SHOWN[code] ?? `${code}: ${attempted.join(", ") || "no models tried"}`);
    this.name = "GatewayError";
  }

  /** The settings or a policy forbid it, so trying again won't help. */
  get refused(): boolean {
    return this.code === "NO_ALLOWED_MODEL" || this.code === "MODEL_NOT_ALLOWED";
  }
}

const MESSAGE_OVERHEAD_TOKENS = 16;
const FALLBACK_CONTEXT = 4_096;
const encoder = new TextEncoder();

// A token covers at least a byte, so counting bytes cannot under-count.
function inputUpperBound(messages: readonly Message[]): number {
  return messages.reduce(
    (total, message) => total + MESSAGE_OVERHEAD_TOKENS + encoder.encode(message.content).length,
    0,
  );
}

const idOf = (route: Route) => `${route.provider}/${route.model}`;

// One model the gateway can try, whoever's key or endpoint reaches it.
type Candidate = {
  id: string;
  model: string;
  price: Route["price"];
  context_window: number;
  /** An endpoint may cut a long prompt short without saying so, so its window is checked. */
  endpoint: boolean;
  open(): ModelProvider | Promise<ModelProvider>;
};

const NO_PRICE = { input: 0, output: 0 };

const excludes = (rule: string, id: string) =>
  rule === "*" ||
  rule === id ||
  (rule.endsWith("/*") && id.startsWith(rule.slice(0, -1))) ||
  (rule.startsWith("*/") && id.slice(id.indexOf("/") + 1) === rule.slice(2));
// English runs near four bytes a token, so only a prompt that clearly overflows is skipped.
const BYTES_PER_TOKEN = 4;

export function createGateway(options: GatewayOptions): Gateway {
  const now = options.now ?? Date.now;

  const listed = (taskClass: TaskClass) =>
    ROUTES[taskClass].filter((route) => route.client_data_safe || options.allowDemoModels === true);

  const usable = (taskClass: TaskClass) =>
    listed(taskClass).filter((route) => options.providers[route.provider] !== undefined);

  const windowOf = (route: Route) =>
    options.contextWindows?.[route.provider] ?? route.context_window;

  function candidates(taskClass: TaskClass, own: readonly OwnModel[]): Candidate[] {
    const byId = new Map(own.map((model) => [model.id, model]));
    const installed = listed(taskClass).flatMap((route): Candidate[] => {
      const id = idOf(route);
      const theirs = byId.get(id);
      const provider = options.providers[route.provider];
      const open = theirs ? () => theirs.open() : provider && (() => provider);
      if (!open) return [];
      const { model, price } = route;
      return [{ id, model, price, context_window: windowOf(route), endpoint: false, open }];
    });
    const extra = (first: boolean) =>
      own.flatMap((m): Candidate[] =>
        m.extra?.first === first
          ? [
              {
                id: m.id,
                model: m.id.slice(m.id.indexOf("/") + 1),
                price: NO_PRICE,
                context_window: m.extra.context_window,
                endpoint: true,
                open: () => m.open(),
              },
            ]
          : [],
      );
    return [...extra(true), ...installed, ...extra(false)];
  }

  // The one place the workspace's settings are applied, so no caller can leave them out.
  async function permitted(taskClass: TaskClass, routing: Routing) {
    if (!options.workspacePolicy) return { allowed: candidates(taskClass, []), narrowed: false };
    try {
      const settings = await options.workspacePolicy(routing);
      const all = candidates(taskClass, settings.own?.(taskClass) ?? []);
      const allowed = all.filter((candidate) => settings.permits(candidate.id));
      return { allowed, narrowed: allowed.length < all.length };
    } catch {
      // Unread settings could forbid anything, so nothing is used.
      throw new GatewayError("SETTINGS_UNAVAILABLE", []);
    }
  }

  async function ordered(request: GatewayCall): Promise<Candidate[]> {
    const { allowed, narrowed } = await permitted(request.task_class, request.routing);
    const routes = allowed.filter(
      (candidate) => !request.exclude?.some((rule) => excludes(rule, candidate.id)),
    );
    if (request.model === undefined) {
      if (routes.length === 0 && narrowed) throw new GatewayError("NO_ALLOWED_MODEL", []);
      return routes;
    }
    const chosen = routes.find((candidate) => candidate.id === request.model);
    // A model the install can't use is refused, never quietly swapped.
    if (!chosen) throw new GatewayError("MODEL_NOT_ALLOWED", []);
    return [chosen, ...routes.filter((candidate) => candidate !== chosen)];
  }

  async function run(
    request: GatewayCall,
    attempt: (provider: ModelProvider, providerRequest: ProviderRequest) => Promise<Completion>,
    started: () => boolean,
  ): Promise<GatewayResult> {
    const startedAt = now();
    const attempted: string[] = [];
    const inputTokens = inputUpperBound(request.messages);
    let remainingUsd = request.budget.max_cost_usd;
    let overBudget = false;
    for (const route of await ordered(request)) {
      if (
        route.endpoint &&
        inputTokens / BYTES_PER_TOKEN + request.budget.max_output > route.context_window
      ) {
        continue;
      }
      const worstCase = costUsd(route.price, inputTokens, request.budget.max_output);
      // Written this way round so a NaN cap refuses instead of passing.
      if (!(worstCase <= remainingUsd)) {
        overBudget = true;
        continue;
      }
      const model = route.id;
      let provider: ModelProvider;
      try {
        provider = await route.open();
      } catch {
        // Nothing was sent, so nothing is taken from the budget.
        attempted.push(model);
        continue;
      }
      let completion: Completion;
      try {
        completion = await attempt(provider, {
          model: route.model,
          messages: request.messages,
          max_output: request.budget.max_output,
        });
      } catch {
        // The provider's error is dropped because it can quote the prompt.
        attempted.push(model);
        // A failed attempt may still be billed, so assume it was.
        remainingUsd -= worstCase;
        // Text already shown can't be taken back, so a half-streamed answer stops here.
        if (started()) throw new GatewayError("STREAM_INTERRUPTED", attempted);
        continue;
      }
      const usage: Usage = completion.usage
        ? { ...completion.usage, estimated: false }
        : { input_tokens: inputTokens, output_tokens: request.budget.max_output, estimated: true };
      const measured = {
        model,
        usage,
        cost_usd: costUsd(route.price, usage.input_tokens, usage.output_tokens),
        latency_ms: now() - startedAt,
      };
      await options.recordUsage({
        ...measured,
        workspace: request.routing.workspace,
        trace: request.trace,
        task_class: request.task_class,
      });
      return {
        output: completion.text,
        ...measured,
        requested_model: request.model ?? null,
        fallback: request.model !== undefined && request.model !== model,
      };
    }
    if (attempted.length) throw new GatewayError("ALL_MODELS_FAILED", attempted);
    throw new GatewayError(overBudget ? "BUDGET_EXCEEDED" : "NO_MODEL_AVAILABLE", attempted);
  }

  const info = (route: Omit<Candidate, "model" | "endpoint" | "open">): ModelInfo => ({
    id: route.id,
    context_window: route.context_window,
    free: route.price.input === 0 && route.price.output === 0,
    price: { input: route.price.input, output: route.price.output },
  });

  return {
    call: (request, signal) =>
      run(
        request,
        (provider, providerRequest) => {
          if (signal?.aborted) throw new Error("aborted");
          return provider.complete(signal ? { ...providerRequest, signal } : providerRequest);
        },
        // A cancelled call must not fall back to another model.
        () => signal?.aborted === true,
      ),

    stream(request, onText, signal) {
      let started = false;
      const emit = (delta: string) => {
        if (delta === "") return;
        started = true;
        onText(delta);
      };
      return run(
        request,
        async (provider, providerRequest) => {
          if (signal?.aborted) throw new Error("aborted");
          const withSignal = signal ? { ...providerRequest, signal } : providerRequest;
          if (provider.stream) return provider.stream(withSignal, emit);
          const completion = await provider.complete(providerRequest);
          emit(completion.text);
          return completion;
        },
        // A cancelled answer must not fall back to another model either.
        () => started || signal?.aborted === true,
      );
    },

    models: (taskClass) =>
      usable(taskClass).map((route) =>
        info({ id: idOf(route), price: route.price, context_window: windowOf(route) }),
      ),

    allowedModels: async (taskClass, routing) =>
      (await permitted(taskClass, routing)).allowed.map(info),

    contextTokens(taskClass) {
      const windows = usable(taskClass).map(windowOf);
      return windows.length ? Math.min(...windows) : FALLBACK_CONTEXT;
    },
  };
}
