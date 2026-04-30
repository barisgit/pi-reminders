export const REMINDER_UPSERT_EVENT = "reminder:upsert";
export const REMINDER_REMOVE_EVENT = "reminder:remove";
export const REMINDER_CLEAR_SOURCE_EVENT = "reminder:clear-source";
export const REMINDER_LIST_EVENT = "reminder:list";

export type ReminderTtl = "request" | "turn" | "persistent" | "session";

export interface ReminderIntent {
  /** Stable unique ID within the producer source. */
  id: string;
  /** Producer namespace, e.g. "pi-dag-tasks", "dcp", "pi-subagents". */
  source: string;
  /** Compact model-facing reminder text. Source/id are not rendered by default. */
  text: string;
  /** Optional compact display label, e.g. "Tasks", "DCP", "Subagents". */
  label?: string;
  /** Higher values render earlier. Default: 0. */
  priority?: number;
  /** Lifecycle policy. Default: "request". */
  ttl?: ReminderTtl;
  /** Optional structured metadata for debugging; never rendered in the normal trailer. */
  metadata?: Record<string, unknown>;
}

export interface ReminderRemoveRequest {
  source: string;
  id: string;
}

export interface ReminderClearSourceRequest {
  source: string;
}

export interface ReminderListRequest {
  source?: string;
  resolve: (snapshot: ReminderSnapshot) => void;
  reject?: (error: unknown) => void;
}

export interface ReminderRecord extends ReminderIntent {
  priority: number;
  ttl: ReminderTtl;
  createdAt: number;
  updatedAt: number;
}

export interface ReminderSnapshot {
  reminders: ReminderRecord[];
  count: number;
}

export interface RenderReminderInput {
  id: string;
  source: string;
  text: string;
  label?: string;
  priority: number;
}
