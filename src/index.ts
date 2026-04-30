import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import {
  buildReminderCacheDiagnostics,
  writeReminderCacheDiagnostics,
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

/** Register the pi-reminders extension hooks and event listeners. */
export function registerReminderExtension(
  pi: ExtensionAPI,
  manager = new ReminderManager(),
): ReminderManager {
  const eventBus = pi.events as any;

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

  pi.on("session_start", () => {
    manager.clearSession();
  });

  pi.on("session_shutdown", () => {
    manager.clearSession();
  });

  pi.on("turn_start", () => {
    manager.expireTurn();
  });

  pi.on("before_provider_request", async (event: ProviderRequestEvent) => {
    const snapshot = manager.snapshot();

    if (!isSupportedProviderPayload(event.payload)) {
      if (snapshot.count > 0) {
        writeReminderCacheDiagnostics(buildReminderCacheDiagnostics({
          payload: event.payload,
          snapshot,
          trailer: null,
          inserted: false,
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
          skippedReason: "empty_trailer",
        }));
      }
      return;
    }

    const result = appendTrailerToAnthropicPayload(event.payload, trailer);
    writeReminderCacheDiagnostics(buildReminderCacheDiagnostics({
      payload: event.payload,
      resultPayload: result,
      snapshot,
      trailer,
      inserted: result !== undefined,
      skippedReason: result === undefined ? "append_failed" : undefined,
    }));
    return result;
  });

  return manager;
}

export default function piReminders(pi: ExtensionAPI): void {
  registerReminderExtension(pi);
}

export function appendTrailerToAnthropicPayload(payload: unknown, trailer: string): unknown | undefined {
  if (isAnthropicMessagesPayload(payload)) {
    return {
      ...payload,
      messages: [
        ...payload.messages,
        buildTrailerMessage(trailer),
      ],
    };
  }

  if (isPiProviderInputPayload(payload)) {
    return {
      ...payload,
      input: [
        ...payload.input,
        buildTrailerMessage(trailer),
      ],
    };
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

function buildTrailerMessage(trailer: string): { role: "user"; content: Array<{ type: "text"; text: string }> } {
  return {
    role: "user",
    content: [
      {
        type: "text",
        text: trailer,
      },
    ],
  };
}

function isSupportedProviderPayload(value: unknown): boolean {
  return isAnthropicMessagesPayload(value) || isPiProviderInputPayload(value);
}

function isAnthropicMessagesPayload(value: unknown): value is Record<string, any> & { messages: unknown[] } {
  return isRecord(value) && Array.isArray(value.messages);
}

function isPiProviderInputPayload(value: unknown): value is Record<string, any> & { input: unknown[] } {
  return isRecord(value) && Array.isArray(value.input);
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null;
}
