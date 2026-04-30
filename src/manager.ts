import { renderReminderTrailer } from "./renderer.js";
import type {
  ReminderClearSourceRequest,
  ReminderIntent,
  ReminderRecord,
  ReminderRemoveRequest,
  ReminderSnapshot,
  ReminderTtl,
} from "./types.js";

const DEFAULT_TTL: ReminderTtl = "request";

/** In-memory store for volatile reminder intents. */
export class ReminderManager {
  private readonly reminders = new Map<string, ReminderRecord>();
  private clock: () => number;

  constructor(options: { clock?: () => number } = {}) {
    this.clock = options.clock ?? Date.now;
  }

  upsert(intent: ReminderIntent): boolean {
    const normalized = normalizeIntent(intent);
    if (!normalized) return false;

    if (normalized.text.trim().length === 0) {
      return this.remove({ source: normalized.source, id: normalized.id });
    }

    const now = this.clock();
    const key = reminderKey(normalized.source, normalized.id);
    const existing = this.reminders.get(key);

    this.reminders.set(key, {
      ...normalized,
      priority: normalized.priority ?? 0,
      ttl: normalized.ttl ?? DEFAULT_TTL,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    });
    return true;
  }

  remove(request: ReminderRemoveRequest): boolean {
    const source = request.source.trim();
    const id = request.id.trim();
    if (!source || !id) return false;
    return this.reminders.delete(reminderKey(source, id));
  }

  clearSource(request: ReminderClearSourceRequest): number {
    const source = request.source.trim();
    if (!source) return 0;

    let removed = 0;
    for (const [key, reminder] of this.reminders) {
      if (reminder.source === source) {
        this.reminders.delete(key);
        removed++;
      }
    }
    return removed;
  }

  clearSession(): void {
    this.reminders.clear();
  }

  expireTurn(): number {
    return this.removeWhere((reminder) => reminder.ttl === "turn");
  }

  snapshot(source?: string): ReminderSnapshot {
    const filtered = this.sortedRecords().filter((reminder) => source === undefined || reminder.source === source);
    return {
      reminders: filtered.map(cloneRecord),
      count: filtered.length,
    };
  }

  render(): string | null {
    return renderReminderTrailer(this.sortedRecords());
  }

  renderForRequest(): string | null {
    const records = this.sortedRecords();
    const rendered = renderReminderTrailer(records);
    this.expireRequestRecords(records);
    return rendered;
  }

  get size(): number {
    return this.reminders.size;
  }

  private sortedRecords(): ReminderRecord[] {
    return [...this.reminders.values()].sort(compareRecords).map(cloneRecord);
  }

  private expireRequestRecords(records: readonly ReminderRecord[]): void {
    for (const reminder of records) {
      if (reminder.ttl === "request") {
        this.reminders.delete(reminderKey(reminder.source, reminder.id));
      }
    }
  }

  private removeWhere(predicate: (reminder: ReminderRecord) => boolean): number {
    let removed = 0;
    for (const [key, reminder] of this.reminders) {
      if (predicate(reminder)) {
        this.reminders.delete(key);
        removed++;
      }
    }
    return removed;
  }
}

function normalizeIntent(intent: ReminderIntent): ReminderIntent | null {
  const source = intent.source?.trim();
  const id = intent.id?.trim();
  if (!source || !id) return null;

  const priority = intent.priority;
  return {
    ...intent,
    source,
    id,
    text: String(intent.text ?? ""),
    label: intent.label?.trim(),
    priority: Number.isFinite(priority) ? Math.trunc(priority as number) : undefined,
    ttl: normalizeTtl(intent.ttl),
    metadata: cloneMetadata(intent.metadata),
  };
}

function normalizeTtl(ttl: ReminderTtl | undefined): ReminderTtl | undefined {
  if (ttl === undefined) return undefined;
  return ttl === "request" || ttl === "turn" || ttl === "persistent" || ttl === "session"
    ? ttl
    : undefined;
}

function reminderKey(source: string, id: string): string {
  return `${source}\u0000${id}`;
}

function compareRecords(a: ReminderRecord, b: ReminderRecord): number {
  return b.priority - a.priority || a.source.localeCompare(b.source) || a.id.localeCompare(b.id);
}

function cloneRecord(record: ReminderRecord): ReminderRecord {
  return {
    ...record,
    metadata: cloneMetadata(record.metadata),
  };
}

function cloneMetadata(metadata: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  return metadata === undefined ? undefined : { ...metadata };
}
