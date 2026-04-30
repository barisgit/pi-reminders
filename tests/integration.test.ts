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

  async trigger(event: string, payload?: any): Promise<unknown[]> {
    const results: unknown[] = [];
    for (const handler of this.hooks.get(event) ?? []) {
      results.push(await handler(payload));
    }
    return results;
  }
}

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

  test("appends a terminal Anthropic user message without mutating the original payload", async () => {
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

    const [result] = await pi.trigger("before_provider_request", { payload });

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
    expect(payload.messages[0].content[0].text).toBe("hello");
  });

  test("appends to live Pi provider input arrays without mutating the original payload", async () => {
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
        content: [
          {
            type: "text",
            text: "hello",
            cache_control: { type: "ephemeral" },
          },
        ],
      },
    ];
    const payload = { model: "claude", input: originalInput };

    const [result] = await pi.trigger("before_provider_request", { payload });

    expect(result).toEqual({
      model: "claude",
      input: [
        originalInput[0],
        {
          role: "user",
          content: [{ type: "text", text: "<reminders>\nTasks: 2 ready tasks\n</reminders>" }],
        },
      ],
    });
    expect(payload.input).toBe(originalInput);
    expect(payload.input).toHaveLength(1);
  });

  test("does not add cache_control in or after the reminder trailer", async () => {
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
    });

    const messages = (result as any).messages;
    const trailerMessage = messages.at(-1);
    expect(JSON.stringify(trailerMessage)).toContain("<reminders>");
    expect(JSON.stringify(trailerMessage)).not.toContain("cache_control");
  });

  test("request TTL reminders expire after provider render attempt", async () => {
    const pi = new MockPi();
    registerReminderExtension(pi as any);

    pi.events.emit(REMINDER_UPSERT_EVENT, {
      source: "dcp",
      id: "one-shot",
      text: "compress now",
      ttl: "request",
    });

    const [unsupported] = await pi.trigger("before_provider_request", { payload: { body: [] } });
    const [first] = await pi.trigger("before_provider_request", { payload: { input: [] } });
    const [second] = await pi.trigger("before_provider_request", { payload: { input: [] } });

    expect(unsupported).toBeUndefined();
    expect((first as any).input.at(-1).content[0].text).toBe("<reminders>\nDCP: compress now\n</reminders>");
    expect(second).toBeUndefined();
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
