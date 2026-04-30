import { describe, expect, test } from "bun:test";

import { ReminderManager } from "../src/manager.js";

describe("ReminderManager", () => {
  test("upsert replaces reminders by source and id", () => {
    let now = 100;
    const manager = new ReminderManager({ clock: () => now++ });

    expect(manager.upsert({ source: "dcp", id: "nudge", text: "first", priority: 1 })).toBe(true);
    expect(manager.upsert({ source: "dcp", id: "nudge", text: "second", priority: 2 })).toBe(true);

    const snapshot = manager.snapshot();
    expect(snapshot.count).toBe(1);
    expect(snapshot.reminders[0]).toMatchObject({ source: "dcp", id: "nudge", text: "second", priority: 2 });
    expect(snapshot.reminders[0].createdAt).toBe(100);
    expect(snapshot.reminders[0].updatedAt).toBe(101);
  });

  test("empty text removes an existing reminder", () => {
    const manager = new ReminderManager();
    manager.upsert({ source: "dcp", id: "nudge", text: "compress", ttl: "persistent" });

    expect(manager.upsert({ source: "dcp", id: "nudge", text: "   " })).toBe(true);
    expect(manager.size).toBe(0);
  });

  test("remove and clearSource delete matching reminders only", () => {
    const manager = new ReminderManager();
    manager.upsert({ source: "dcp", id: "a", text: "A", ttl: "persistent" });
    manager.upsert({ source: "dcp", id: "b", text: "B", ttl: "persistent" });
    manager.upsert({ source: "pi-dag-tasks", id: "a", text: "Tasks", ttl: "persistent" });

    expect(manager.remove({ source: "dcp", id: "a" })).toBe(true);
    expect(manager.snapshot().reminders.map((r) => `${r.source}:${r.id}`)).toEqual([
      "dcp:b",
      "pi-dag-tasks:a",
    ]);

    expect(manager.clearSource({ source: "dcp" })).toBe(1);
    expect(manager.snapshot().reminders.map((r) => `${r.source}:${r.id}`)).toEqual(["pi-dag-tasks:a"]);
  });

  test("request TTL expires after render attempt", () => {
    const manager = new ReminderManager();
    manager.upsert({ source: "dcp", id: "request", text: "one-shot", ttl: "request" });
    manager.upsert({ source: "dcp", id: "persistent", text: "keep", ttl: "persistent" });

    expect(manager.renderForRequest()).toBe("<reminders>\nDCP: keep; one-shot\n</reminders>");
    expect(manager.snapshot().reminders.map((r) => r.id)).toEqual(["persistent"]);
  });

  test("turn TTL expires on turn boundary", () => {
    const manager = new ReminderManager();
    manager.upsert({ source: "dcp", id: "turn", text: "this turn", ttl: "turn" });
    manager.upsert({ source: "dcp", id: "session", text: "this session", ttl: "session" });

    expect(manager.expireTurn()).toBe(1);
    expect(manager.snapshot().reminders.map((r) => r.id)).toEqual(["session"]);
  });

  test("session shutdown clears session and persistent reminders", () => {
    const manager = new ReminderManager();
    manager.upsert({ source: "dcp", id: "persistent", text: "keep", ttl: "persistent" });
    manager.upsert({ source: "tasks", id: "session", text: "session", ttl: "session" });

    manager.clearSession();
    expect(manager.size).toBe(0);
  });

  test("render order is deterministic by group priority, label, and reminder id", () => {
    const manager = new ReminderManager();
    manager.upsert({ source: "pi-dag-tasks", id: "state", text: "tasks", priority: 5, ttl: "persistent" });
    manager.upsert({ source: "dcp", id: "b", text: "second", priority: 10, ttl: "persistent" });
    manager.upsert({ source: "dcp", id: "a", text: "first", priority: 10, ttl: "persistent" });
    manager.upsert({ source: "pi-subagents", id: "status", text: "subagent", priority: 5, ttl: "persistent" });

    expect(manager.render()).toBe(
      [
        "<reminders>",
        "DCP: first; second",
        "Subagents: subagent",
        "Tasks: tasks",
        "</reminders>",
      ].join("\n")
    );
  });

  test("snapshot clones records and filters by source", () => {
    const manager = new ReminderManager();
    manager.upsert({ source: "dcp", id: "a", text: "A", ttl: "persistent", metadata: { nested: true } });
    manager.upsert({ source: "tasks", id: "b", text: "B", ttl: "persistent" });

    const snapshot = manager.snapshot("dcp");
    expect(snapshot.count).toBe(1);
    snapshot.reminders[0].text = "mutated";
    snapshot.reminders[0].metadata = { changed: true };

    expect(manager.snapshot("dcp").reminders[0]).toMatchObject({ text: "A", metadata: { nested: true } });
  });

  test("invalid source or id is rejected without changing state", () => {
    const manager = new ReminderManager();
    expect(manager.upsert({ source: "", id: "x", text: "bad" })).toBe(false);
    expect(manager.upsert({ source: "dcp", id: " ", text: "bad" })).toBe(false);
    expect(manager.size).toBe(0);
  });
});
