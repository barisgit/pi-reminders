import { describe, expect, test } from "bun:test";

import { registerReminderExtension } from "../src/index.js";
import {
  REMINDER_CLEAR_SOURCE_EVENT,
  REMINDER_LIST_EVENT,
  REMINDER_REMOVE_EVENT,
  REMINDER_UPSERT_EVENT,
} from "../src/types.js";
import type { ReminderSnapshot } from "../src/types.js";

class MockEvents {
  private readonly handlers = new Map<string, Array<(payload: unknown) => void>>();

  on(event: string, handler: (payload: unknown) => void): void {
    const handlers = this.handlers.get(event) ?? [];
    handlers.push(handler);
    this.handlers.set(event, handlers);
  }

  emit(event: string, payload?: unknown): void {
    for (const handler of this.handlers.get(event) ?? []) {
      handler(payload);
    }
  }
}

class MockPi {
  readonly events = new MockEvents();
  private readonly hooks = new Map<string, Array<(event?: any, ctx?: any) => unknown>>();

  on(event: string, handler: (event?: any, ctx?: any) => unknown): void {
    const handlers = this.hooks.get(event) ?? [];
    handlers.push(handler);
    this.hooks.set(event, handlers);
  }

  async trigger(event: string, payload?: any, ctx?: any): Promise<unknown[]> {
    const results: unknown[] = [];
    for (const handler of this.hooks.get(event) ?? []) {
      results.push(await handler(payload, ctx));
    }
    return results;
  }
}

const anthropicCtx = { model: { api: "anthropic-messages" } };
const openAiCtx = { model: { api: "openai-responses" } };
const codexCtx = { model: { api: "openai-codex-responses" } };
const unsupportedCtx = { model: { api: "google-generative-ai" } };

describe("pi-reminders extension integration", () => {
  test("wires reminder events to the manager", async () => {
    const pi = new MockPi();
    registerReminderExtension(pi as any);

    pi.events.emit(REMINDER_UPSERT_EVENT, {
      source: "dcp",
      id: "nudge",
      text: "compress older closed ranges",
      ttl: "persistent",
    });

    let snapshot: ReminderSnapshot | undefined;
    pi.events.emit(REMINDER_LIST_EVENT, {
      resolve: (value: ReminderSnapshot) => {
        snapshot = value;
      },
    });

    expect(snapshot?.count).toBe(1);
    expect(snapshot?.reminders[0]).toMatchObject({ source: "dcp", id: "nudge" });

    pi.events.emit(REMINDER_REMOVE_EVENT, { source: "dcp", id: "nudge" });
    pi.events.emit(REMINDER_UPSERT_EVENT, {
      source: "pi-dag-tasks",
      id: "state",
      text: "1 active task",
      ttl: "persistent",
    });
    pi.events.emit(REMINDER_CLEAR_SOURCE_EVENT, { source: "pi-dag-tasks" });

    pi.events.emit(REMINDER_LIST_EVENT, {
      resolve: (value: ReminderSnapshot) => {
        snapshot = value;
      },
    });

    expect(snapshot?.count).toBe(0);
  });

  test("anthropic adapter appends text blocks without mutating the original payload", async () => {
    const pi = new MockPi();
    registerReminderExtension(pi as any);

    pi.events.emit(REMINDER_UPSERT_EVENT, {
      source: "pi-dag-tasks",
      id: "state",
      text: "2 ready tasks",
      ttl: "persistent",
    });

    const originalMessages = [
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "hello",
            cache_control: { type: "ephemeral" },
          },
        ],
      },
    ];
    const payload = { model: "claude", messages: originalMessages };

    const [contextResult] = await pi.trigger("context", { messages: originalMessages }, anthropicCtx);
    const [result] = await pi.trigger("before_provider_request", { payload }, anthropicCtx);

    expect(contextResult).toBeUndefined();
    expect(result).toEqual({
      model: "claude",
      messages: [
        originalMessages[0],
        {
          role: "user",
          content: [{ type: "text", text: "<reminders>\nTasks: 2 ready tasks\n</reminders>" }],
        },
      ],
    });
    expect(payload.messages).toBe(originalMessages);
    expect(payload.messages).toHaveLength(1);
  });

  test("openai responses adapter appends input_text blocks", async () => {
    const pi = new MockPi();
    registerReminderExtension(pi as any);

    pi.events.emit(REMINDER_UPSERT_EVENT, {
      source: "pi-dag-tasks",
      id: "state",
      text: "2 ready tasks",
      ttl: "persistent",
    });

    const originalInput = [
      {
        role: "user",
        content: [{ type: "input_text", text: "hello" }],
      },
    ];
    const payload = { model: "gpt", input: originalInput };

    const [contextResult] = await pi.trigger("context", { messages: originalInput }, openAiCtx);
    const [result] = await pi.trigger("before_provider_request", { payload }, openAiCtx);

    expect(contextResult).toBeUndefined();
    expect(result).toEqual({
      model: "gpt",
      input: [
        originalInput[0],
        {
          role: "user",
          content: [{ type: "input_text", text: "<reminders>\nTasks: 2 ready tasks\n</reminders>" }],
        },
      ],
    });
    expect(payload.input).toBe(originalInput);
    expect(payload.input).toHaveLength(1);
  });

  test("openai codex responses adapter appends input_text blocks", async () => {
    const pi = new MockPi();
    registerReminderExtension(pi as any);

    pi.events.emit(REMINDER_UPSERT_EVENT, {
      source: "pi-dag-tasks",
      id: "state",
      text: "2 ready tasks",
      ttl: "persistent",
    });

    const [result] = await pi.trigger(
      "before_provider_request",
      { payload: { input: [] } },
      codexCtx,
    );

    expect((result as any).input.at(-1).content[0].type).toBe("input_text");
  });

  test("unsupported providers use context fallback without mutating messages", async () => {
    const pi = new MockPi();
    registerReminderExtension(pi as any);

    pi.events.emit(REMINDER_UPSERT_EVENT, {
      source: "pi-dag-tasks",
      id: "state",
      text: "2 ready tasks",
      ttl: "persistent",
    });

    const messages = [
      { role: "assistant", content: [{ type: "text", text: "working" }] },
      { role: "toolResult", content: [{ type: "text", text: "done" }] },
    ];

    const [result] = await pi.trigger("context", { messages }, unsupportedCtx);
    const [providerResult] = await pi.trigger("before_provider_request", { payload: { input: [] } }, unsupportedCtx);

    expect(providerResult).toBeUndefined();
    expect((result as any).messages).toHaveLength(2);
    expect((result as any).messages[1].content.at(-1)).toEqual({
      type: "text",
      text: "\n\n<reminders>\nTasks: 2 ready tasks\n</reminders>",
    });
    expect(messages[1].content).toEqual([{ type: "text", text: "done" }]);
  });

  test("unsupported context fallback does not synthesize a message when there is no anchor", async () => {
    const pi = new MockPi();
    registerReminderExtension(pi as any);

    pi.events.emit(REMINDER_UPSERT_EVENT, {
      source: "pi-dag-tasks",
      id: "state",
      text: "2 ready tasks",
      ttl: "persistent",
    });

    const [result] = await pi.trigger(
      "context",
      { messages: [{ role: "assistant", content: [{ type: "text", text: "working" }] }] },
      unsupportedCtx,
    );

    expect(result).toBeUndefined();
  });

  test("request TTL reminders expire on the correct injection path", async () => {
    const supportedPi = new MockPi();
    registerReminderExtension(supportedPi as any);
    supportedPi.events.emit(REMINDER_UPSERT_EVENT, {
      source: "dcp",
      id: "one-shot",
      text: "compress now",
      ttl: "request",
    });

    const [supportedContext] = await supportedPi.trigger("context", { messages: [] }, openAiCtx);
    const [firstProvider] = await supportedPi.trigger("before_provider_request", { payload: { input: [] } }, openAiCtx);
    const [secondProvider] = await supportedPi.trigger("before_provider_request", { payload: { input: [] } }, openAiCtx);

    expect(supportedContext).toBeUndefined();
    expect((firstProvider as any).input.at(-1).content[0].text).toBe("<reminders>\nDCP: compress now\n</reminders>");
    expect(secondProvider).toBeUndefined();

    const fallbackPi = new MockPi();
    registerReminderExtension(fallbackPi as any);
    fallbackPi.events.emit(REMINDER_UPSERT_EVENT, {
      source: "dcp",
      id: "one-shot",
      text: "compress now",
      ttl: "request",
    });

    const [firstContext] = await fallbackPi.trigger(
      "context",
      { messages: [{ role: "user", content: "hello" }] },
      unsupportedCtx,
    );
    const [secondContext] = await fallbackPi.trigger(
      "context",
      { messages: [{ role: "user", content: "hello" }] },
      unsupportedCtx,
    );

    expect((firstContext as any).messages[0].content).toContain("<reminders>");
    expect(secondContext).toBeUndefined();
  });

  test("does not add cache_control in or after provider-adapter trailers", async () => {
    const pi = new MockPi();
    registerReminderExtension(pi as any);

    pi.events.emit(REMINDER_UPSERT_EVENT, {
      source: "dcp",
      id: "safe-ranges",
      text: "Safe: m0041-m0097",
      ttl: "persistent",
    });

    const [result] = await pi.trigger("before_provider_request", {
      payload: {
        messages: [
          {
            role: "user",
            content: [{ type: "text", text: "stable", cache_control: { type: "ephemeral" } }],
          },
        ],
      },
    }, anthropicCtx);

    const messages = (result as any).messages;
    const trailerMessage = messages.at(-1);
    expect(JSON.stringify(trailerMessage)).toContain("<reminders>");
    expect(JSON.stringify(trailerMessage)).not.toContain("cache_control");
  });

  test("session and turn hooks clear matching TTLs", async () => {
    const pi = new MockPi();
    registerReminderExtension(pi as any);

    pi.events.emit(REMINDER_UPSERT_EVENT, { source: "dcp", id: "turn", text: "turn", ttl: "turn" });
    pi.events.emit(REMINDER_UPSERT_EVENT, { source: "dcp", id: "session", text: "session", ttl: "session" });

    await pi.trigger("turn_start");

    let snapshot: ReminderSnapshot | undefined;
    pi.events.emit(REMINDER_LIST_EVENT, {
      resolve: (value: ReminderSnapshot) => {
        snapshot = value;
      },
    });
    expect(snapshot?.reminders.map((reminder) => reminder.id)).toEqual(["session"]);

    await pi.trigger("session_shutdown");
    pi.events.emit(REMINDER_LIST_EVENT, {
      resolve: (value: ReminderSnapshot) => {
        snapshot = value;
      },
    });
    expect(snapshot?.count).toBe(0);
  });
});
