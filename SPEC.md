# SPEC: Pi Reminders

## 1. Purpose

`pi-reminders` is the shared, cache-aware reminder injection package for Pi.

It centralizes dynamic guidance that extensions currently append into transcript history, tool results, or extension-owned rendered blocks. Packages such as `pi-dag-tasks`, `pi-dynamic-context-pruning`, and `pi-subagents` publish reminder intents over Pi's event bus. `pi-reminders` aggregates those intents and injects one volatile reminder trailer into the provider request.

The core goal is to preserve prompt-cache stability: reminders must help the agent without mutating checkpointed conversation state or causing large Anthropic cache rewrites.

## 2. Problem

Several Pi extensions need to remind the agent about transient state:

- task status and ready work from `pi-dag-tasks`
- compression nudges, protected-tail hints, and safe ranges from `pi-dynamic-context-pruning`
- async subagent attention/status hints from `pi-subagents`

The unsafe pattern is to append these reminders directly into existing message content, tool results, or rendered compression blocks. That mutates prompt text that may already be inside a cached checkpoint. With Anthropic prompt caching, a later `cache_control: { type: "ephemeral" }` marker is a cache breakpoint/write marker, not an instruction to exclude volatile text from the cache key. If volatile reminder text appears before or at a later cache breakpoint, Claude can miss the previous checkpoint and write a large new cache entry.

Observed failure mode:

```text
[stable prefix]
[old tool result + injected <task-reminder>]  <-- cached in prior request
...
[later cache breakpoint]

next request:
[stable prefix]
[old tool result without/with changed reminder]  <-- byte mismatch
...
[later cache breakpoint]
=> cache read falls back to early prefix; cache write spikes
```

## 3. Product direction

`pi-reminders` should become the one shared runtime that owns volatile reminder injection for Pi extensions.

Desired flow:

```text
pi-dag-tasks / DCP / subagents / future extensions
  -> pi.events.emit("reminder:upsert", reminderIntent)
    -> pi-reminders manager aggregates, dedups, sorts, expires
      -> before provider request / context rendering boundary
        -> append one volatile uncached trailer after stable cached content
          -> provider receives current reminders without transcript mutation
```

Only `pi-reminders` should inject reminder text into model-facing provider payloads. Producer packages should publish intent, not mutate prompt history.

## 4. Goals

- Provide a neutral event-bus contract for extensions to publish reminder intents.
- Preserve prompt-cache stability by keeping reminders outside cached/checkpointed history.
- Inject reminders as a provider-request overlay, not durable conversation state.
- Ensure equivalent reminder sets render byte-stably through deterministic ordering and formatting.
- Support priority, source ownership, TTL, deduplication, and removal.
- Provide a migration path for existing task reminders, DCP nudges, and subagent attention messages.
- Make cache behavior explicit in tests and documentation.

## 5. Non-goals

`pi-reminders` must not become:

- a task manager or replacement for `pi-dag-tasks`
- a DCP compression policy engine
- a subagent scheduler
- a generic notification/UI system
- a prompt-cache router for all provider content
- a persistence layer for durable conversation memory
- a package that adds `cache_control` to volatile reminders

## 6. Cache invariants

These invariants are mandatory:

1. **Do not mutate existing transcript messages.**
   Reminder injection must not append text to prior user, assistant, tool result, bash execution, or compressed-block messages.

2. **Do not mutate tool results.**
   Tool outputs are often checkpointed. Reminder text must not be appended to `tool_result` content.

3. **Do not mutate DCP compression blocks.**
   Compression blocks represent stable summaries/checkpoints. Reminders and nudges must be rendered separately.

4. **Do not persist reminders into history.**
   Reminder text is a provider-request overlay and should be discarded after rendering unless the producer explicitly republishes it.

5. **Do not put `cache_control` on reminders.**
   Anthropic `cache_control: { type: "ephemeral" }` is a cache breakpoint/write marker. Volatile reminder text must not be a cache breakpoint.

6. **Do not place a cache breakpoint after the volatile trailer.**
   The stable cached region ends before reminders. The reminder trailer is intentionally uncached tail content.

7. **Render deterministically.**
   For the same active reminder set, output order and formatting must be byte-stable.

Target provider shape:

```text
[stable cacheable provider payload]
[latest stable cache breakpoint, if any]
[volatile reminder trailer with no cache_control]
```

## 7. Event namespace

Mirror the lightweight event-bus style used by `pi-prune-router`.

Initial event names:

- `reminder:upsert`
- `reminder:remove`
- `reminder:clear-source`
- `reminder:list`

Optional future events:

- `reminder:register-renderer`
- `reminder:rendered`
- `reminder:debug-snapshot`

Shared constants should be exported by the package so producer extensions do not duplicate string literals.

## 8. Reminder intent contract

Initial TypeScript shape:

```ts
export interface ReminderIntent {
  /** Stable unique ID within the producer source. */
  id: string;

  /** Producer namespace, e.g. "pi-dag-tasks", "dcp", "pi-subagents". */
  source: string;

  /** Model-facing reminder body. The manager may wrap it in a shared trailer. */
  text: string;

  /** Higher values render earlier. Default: 0. */
  priority?: number;

  /** Lifecycle policy. Default: "request". */
  ttl?: ReminderTtl;

  /** Optional replacement key for deduping related reminders. */
  dedupeKey?: string;

  /** Optional structured metadata for debugging; not necessarily rendered. */
  metadata?: Record<string, unknown>;
}

export type ReminderTtl =
  | "request"      // expires after the next provider-request render
  | "turn"         // expires at the next turn boundary
  | "untilChanged" // remains until upserted/removed by same source+id
  | "session";     // remains until session shutdown or explicit removal
```

Upsert semantics:

- key: `(source, id)`
- a later upsert with the same key replaces the previous reminder
- `text` must be complete model-facing content from the producer
- empty or whitespace-only text removes the reminder

Removal semantics:

```ts
export interface ReminderRemoveRequest {
  source: string;
  id: string;
}

export interface ReminderClearSourceRequest {
  source: string;
}
```

List/debug semantics:

```ts
export interface ReminderListRequest {
  source?: string;
  resolve: (snapshot: ReminderSnapshot) => void;
  reject?: (error: unknown) => void;
}
```

## 9. Rendering model

The manager renders active reminders into a single trailer.

Recommended wrapper:

```xml
<pi-reminders>
<reminder source="pi-dag-tasks" id="current-state">
...
</reminder>
<reminder source="dcp" id="compress-nudge">
...
</reminder>
</pi-reminders>
```

Rendering order:

1. descending `priority`
2. ascending `source`
3. ascending `id`

Formatting requirements:

- stable newline convention
- no timestamps unless supplied by the producer as stable text
- no random IDs
- no object key order leakage from metadata
- no `cache_control` on trailer blocks

The trailer should be appended as late as possible in the provider payload while still being visible to the model before generation.

## 10. Pi integration points

`pi-reminders` should be a normal Pi extension package:

```text
pi-reminders/
  SPEC.md
  README.md
  package.json
  tsconfig.json
  src/
    index.ts
    types.ts
    manager.ts
```

Expected entrypoint:

```ts
export default function (pi: ExtensionAPI): void {
  // register event listeners
  // hook provider/context boundary
  // clean up per-session state
}
```

Expected hooks/events to inspect during implementation:

- `pi.events.on(...)` for producer API
- `pi.on("session_start", ...)` for store initialization
- `pi.on("session_shutdown", ...)` for cleanup
- `pi.on("turn_start", ...)` for turn TTL expiration
- the provider-request hook used by Pi extensions to adjust model-facing payloads, preferably after stable provider cache breakpoints are known

The preferred injection boundary is provider-request time, after stable cache breakpoints and before the request is sent. If Pi only exposes a `context` hook for message mutation, implementation must still preserve the invariants: append a fresh terminal reminder message/trailer only for the current render, never mutate existing message objects or saved transcript state, and ensure no later cache marker includes the volatile trailer.

## 11. Producer integration plan

### `pi-dag-tasks`

Current task reminders should move from direct injection into last user/tool-result content to `reminder:upsert`.

Recommended IDs:

- source: `pi-dag-tasks`
- id: `current-state`
- TTL: `request` or `untilChanged`
- priority: high

Task tools may still suppress the next reminder, but suppression should be expressed by removing or not publishing the reminder, not by altering message history.

### `pi-dynamic-context-pruning`

DCP nudges should become reminder intents.

Recommended IDs:

- `compress-nudge`
- `protected-tail-warning`
- `safe-range-hints`

DCP must stop appending nudge text to the latest visible user/assistant message. Compression block materialization should remain separate from reminder rendering.

### `pi-subagents`

Async attention/status hints should become reminder intents when they are volatile guidance rather than durable transcript events.

Recommended IDs:

- `async-attention:<runId>`
- `async-complete:<runId>`

Subagent summaries that are intended as durable conversation content are not reminders and should not use this path.

## 12. Failure behavior

Reminder injection is best-effort and must not block provider requests.

- Invalid reminder payloads should be rejected/logged without breaking the session.
- Producer exceptions should not affect other reminders.
- If rendering fails, skip the trailer and optionally emit a debug log.
- If no reminders are active, do not add an empty trailer.

## 13. Testing requirements

Initial tests should cover:

- upsert replaces by `(source, id)`
- remove and clear-source behavior
- TTL expiration for `request`, `turn`, and `session`
- deterministic ordering by priority/source/id
- dedupe behavior when `dedupeKey` is present
- no reminder output when store is empty
- rendered trailer contains no `cache_control`
- injection appends only a new volatile trailer and does not mutate existing message/tool-result/compressed-block objects
- equivalent reminder sets render byte-identically
- producer integration shims for tasks and DCP can publish without direct message mutation

Cache-focused verification should include proxy-log inspection:

- reminder text appears only in the final volatile trailer
- no cache breakpoint appears after the trailer
- previous transcript/tool-result/compression-block bytes remain unchanged across reminder changes

## 14. Open questions

- Which Pi hook is the most precise provider-request boundary for appending the volatile trailer across Anthropic, OpenAI, and other providers?
- Can Pi core expose an explicit "uncached tail" provider hook so extensions do not need provider-specific payload knowledge?
- Should `pi-reminders` provide a debug command or tool, or only event-bus APIs?
- Which TTL should `pi-dag-tasks` use for normal task state: `request` republished each render, or `untilChanged` updated on task store changes?
- Should trailer XML be fixed by `pi-reminders`, or should producers provide fully wrapped XML sections?
- How should duplicate semantic reminders from multiple packages be resolved without hiding important guidance?

## 15. Success criteria

The first useful version is complete when:

- `pi-reminders` exposes stable event names and shared types.
- Producer packages can publish, replace, remove, and clear reminder intents.
- The manager renders a deterministic volatile trailer.
- The trailer is injected without mutating prior transcript/tool-result/compressed-block content.
- No `cache_control` is attached to reminders or placed after them.
- `pi-dag-tasks` and DCP can migrate their reminders/nudges away from direct message mutation.
- Anthropic proxy logs show reminder changes do not invalidate the stable cached prefix.
