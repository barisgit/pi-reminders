import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import {
  buildReminderCacheDiagnostics,
  writeReminderCacheDiagnostics,
  writeReminderDiagnostic,
} from "./debug.js";
import { ReminderManager } from "./manager.js";
import {
  REMINDER_CLEAR_SOURCE_EVENT,
  REMINDER_LIST_EVENT,
  REMINDER_REMOVE_EVENT,
  REMINDER_UPSERT_EVENT,
} from "./types.js";
import type {
  ReminderClearSourceRequest,
  ReminderIntent,
  ReminderListRequest,
  ReminderRemoveRequest,
} from "./types.js";

interface ProviderRequestEvent {
  payload?: unknown;
}

interface ExtensionLikeContext {
  model?: { api?: string; provider?: string };
  sessionManager?: {
    getSessionId?: () => string;
    getCwd?: () => string;
  };
}

type PayloadShape = "messages" | "input";

type ProviderAdapter = {
  name: string;
  providerApis: ReadonlySet<string>;
  payloadShape: PayloadShape;
  contentType: "text" | "input_text";
};

const ANTHROPIC_ADAPTER: ProviderAdapter = {
  name: "anthropic-messages",
  providerApis: new Set(["anthropic-messages"]),
  payloadShape: "messages",
  contentType: "text",
};

const OPENAI_RESPONSES_ADAPTER: ProviderAdapter = {
  name: "openai-responses",
  providerApis: new Set(["openai-responses", "azure-openai-responses", "openai-codex-responses"]),
  payloadShape: "input",
  contentType: "input_text",
};

const PROVIDER_ADAPTERS = [ANTHROPIC_ADAPTER, OPENAI_RESPONSES_ADAPTER] as const;

/** Register the pi-reminders extension hooks and event listeners. */
export function registerReminderExtension(
  pi: ExtensionAPI,
  manager = new ReminderManager(),
): ReminderManager {
  const eventBus = pi.events as any;

  writeReminderDiagnostic({
    event: "reminder_extension_init",
  });

  eventBus.on(REMINDER_UPSERT_EVENT, (payload: unknown) => {
    if (isRecord(payload)) manager.upsert(payload as ReminderIntent);
  });

  eventBus.on(REMINDER_REMOVE_EVENT, (payload: unknown) => {
    if (isRecord(payload)) manager.remove(payload as ReminderRemoveRequest);
  });

  eventBus.on(REMINDER_CLEAR_SOURCE_EVENT, (payload: unknown) => {
    if (isRecord(payload)) manager.clearSource(payload as ReminderClearSourceRequest);
  });

  eventBus.on(REMINDER_LIST_EVENT, (payload: unknown) => {
    if (isRecord(payload) && typeof payload.resolve === "function") {
      handleListRequest(manager, payload as ReminderListRequest);
    }
  });

  pi.on("session_start", (_event, ctx: ExtensionLikeContext) => {
    manager.clearSession();
    writeReminderDiagnostic({
      event: "reminder_session_start",
      sessionId: getSessionId(ctx),
      cwd: getCwd(ctx),
      providerApi: getProviderApi(ctx),
    });
  });

  pi.on("session_shutdown", () => {
    manager.clearSession();
  });

  pi.on("turn_start", () => {
    manager.expireTurn();
  });

  (pi as any).on("context", (event: { messages?: unknown[] }, ctx: ExtensionLikeContext) => {
    const providerApi = getProviderApi(ctx);
    const snapshot = manager.snapshot();

    if (selectProviderAdapter(providerApi)) return;
    if (snapshot.count === 0) return;

    const trailer = manager.renderForRequest();
    if (!trailer) {
      writeReminderCacheDiagnostics(buildReminderCacheDiagnostics({
        snapshot,
        trailer: null,
        inserted: false,
        providerApi,
        strategy: "context-fallback-empty",
        skippedReason: "empty_trailer",
      }));
      return;
    }

    const result = appendTrailerToContextMessages(event.messages, trailer);
    const inserted = result !== undefined;
    writeReminderCacheDiagnostics(buildReminderCacheDiagnostics({
      snapshot,
      trailer,
      inserted,
      providerApi,
      strategy: inserted ? "context-fallback" : "unsupported-no-anchor",
      skippedReason: inserted ? undefined : "no_user_side_anchor",
    }));

    return result ? { messages: result } : undefined;
  });

  pi.on("before_provider_request", async (event: ProviderRequestEvent, ctx: ExtensionLikeContext) => {
    const providerApi = getProviderApi(ctx);
    const adapter = selectProviderAdapter(providerApi);
    const snapshot = manager.snapshot();

    writeReminderDiagnostic({
      event: "reminder_provider_hook",
      providerApi,
      provider: getProvider(ctx),
      sessionId: getSessionId(ctx),
      cwd: getCwd(ctx),
      payloadShape: detectPayloadShape(event.payload),
      activeReminderCount: snapshot.count,
      hasAdapter: adapter !== undefined,
      adapterName: adapter?.name,
    });

    if (!adapter) {
      if (snapshot.count > 0) {
        writeReminderCacheDiagnostics(buildReminderCacheDiagnostics({
          payload: event.payload,
          snapshot,
          trailer: null,
          inserted: false,
          providerApi,
          strategy: "provider-unsupported",
          skippedReason: "unsupported_provider_api",
        }));
      }
      return;
    }

    if (!isAdapterPayload(adapter, event.payload)) {
      if (snapshot.count > 0) {
        writeReminderCacheDiagnostics(buildReminderCacheDiagnostics({
          payload: event.payload,
          snapshot,
          trailer: null,
          inserted: false,
          providerApi,
          strategy: "provider-adapter",
          adapterName: adapter.name,
          skippedReason: "unsupported_payload_shape",
        }));
      }
      return;
    }

    const trailer = manager.renderForRequest();
    if (!trailer) {
      if (snapshot.count > 0) {
        writeReminderCacheDiagnostics(buildReminderCacheDiagnostics({
          payload: event.payload,
          snapshot,
          trailer: null,
          inserted: false,
          providerApi,
          strategy: "provider-adapter-empty",
          adapterName: adapter.name,
          skippedReason: "empty_trailer",
        }));
      }
      return;
    }

    const result = appendTrailerWithAdapter(adapter, event.payload, trailer);
    writeReminderCacheDiagnostics(buildReminderCacheDiagnostics({
      payload: event.payload,
      resultPayload: result,
      snapshot,
      trailer,
      inserted: result !== undefined,
      providerApi,
      strategy: "provider-adapter",
      adapterName: adapter.name,
      skippedReason: result === undefined ? "append_failed" : undefined,
    }));
    return result;
  });

  return manager;
}

export default function piReminders(pi: ExtensionAPI): void {
  registerReminderExtension(pi);
}

export function appendTrailerWithAdapter(adapter: ProviderAdapter, payload: unknown, trailer: string): unknown | undefined {
  if (!isAdapterPayload(adapter, payload)) return undefined;
  const message = buildProviderTrailerMessage(trailer, adapter.contentType);

  if (adapter.payloadShape === "messages") {
    return {
      ...payload,
      messages: [...payload.messages, message],
    };
  }

  return {
    ...payload,
    input: [...payload.input, message],
  };
}

export function appendTrailerToContextMessages(messages: unknown, trailer: string): unknown[] | undefined {
  if (!Array.isArray(messages)) return undefined;

  const clonedMessages = messages.map(cloneMessage);
  for (let index = clonedMessages.length - 1; index >= 0; index--) {
    const message = clonedMessages[index];
    if (!isUserSideReminderAnchor(message)) continue;
    if (appendTrailerToMessage(message, trailer)) return clonedMessages;
  }

  return undefined;
}

function handleListRequest(manager: ReminderManager, request: ReminderListRequest): void {
  try {
    request.resolve(manager.snapshot(request.source));
  } catch (error) {
    request.reject?.(error);
  }
}

function selectProviderAdapter(providerApi: string | undefined): ProviderAdapter | undefined {
  if (!providerApi) return undefined;
  return PROVIDER_ADAPTERS.find((adapter) => adapter.providerApis.has(providerApi));
}

function getProviderApi(ctx: ExtensionLikeContext | undefined): string | undefined {
  return typeof ctx?.model?.api === "string" ? ctx.model.api : undefined;
}

function getProvider(ctx: ExtensionLikeContext | undefined): string | undefined {
  return typeof ctx?.model?.provider === "string" ? ctx.model.provider : undefined;
}

function getSessionId(ctx: ExtensionLikeContext | undefined): string | undefined {
  try {
    return ctx?.sessionManager?.getSessionId?.();
  } catch {
    return undefined;
  }
}

function getCwd(ctx: ExtensionLikeContext | undefined): string | undefined {
  try {
    return ctx?.sessionManager?.getCwd?.();
  } catch {
    return undefined;
  }
}

function detectPayloadShape(payload: unknown): PayloadShape | "unsupported" {
  if (!isRecord(payload)) return "unsupported";
  if (Array.isArray(payload.messages)) return "messages";
  if (Array.isArray(payload.input)) return "input";
  return "unsupported";
}

function buildProviderTrailerMessage(
  trailer: string,
  contentType: "text" | "input_text",
): { role: "user"; content: Array<{ type: "text" | "input_text"; text: string }> } {
  return {
    role: "user",
    content: [
      {
        type: contentType,
        text: trailer,
      },
    ],
  };
}

function appendTrailerToMessage(message: any, trailer: string): boolean {
  if (!message) return false;
  const reminderText = `\n\n${trailer}`;

  if (typeof message.content === "string") {
    message.content = `${message.content}${reminderText}`;
    return true;
  }

  if (!Array.isArray(message.content)) return false;
  message.content = [...message.content, { type: "text", text: reminderText }];
  return true;
}

function isUserSideReminderAnchor(message: any): boolean {
  return message?.role === "user" || message?.role === "toolResult" || message?.role === "bashExecution";
}

function cloneMessage(message: any): any {
  if (!isRecord(message)) return message;
  const clone = { ...message };
  if (Array.isArray(clone.content)) {
    clone.content = clone.content.map((part: any) => (isRecord(part) ? { ...part } : part));
  }
  return clone;
}

function isAdapterPayload(adapter: ProviderAdapter, value: unknown): value is Record<string, any> & { messages: unknown[]; input: unknown[] } {
  if (!isRecord(value)) return false;
  if (adapter.payloadShape === "messages") return Array.isArray(value.messages);
  return Array.isArray(value.input);
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null;
}
