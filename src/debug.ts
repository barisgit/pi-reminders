import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { deriveLabel } from "./renderer.js";
import type { ReminderSnapshot } from "./types.js";

const DEBUG_LOG_PATH = join(homedir(), ".pi", "log", "reminders.jsonl");

export interface ReminderCacheDiagnosticsInput {
  payload: unknown;
  resultPayload?: unknown;
  snapshot: ReminderSnapshot;
  trailer: string | null;
  inserted: boolean;
  skippedReason?: string;
}

export interface ReminderCacheDiagnostics {
  event: "reminder_cache_diagnostics";
  timestamp: string;
  inserted: boolean;
  skippedReason?: string;
  messagesBefore: number | null;
  messagesAfter: number | null;
  activeReminderCount: number;
  activeReminderSources: string[];
  activeReminderLabels: string[];
  trailerChars: number;
  trailerHash: string | null;
  stablePrefixHash: string | null;
  cacheControlBeforeCount: number;
  cacheControlBeforePaths: string[];
  cacheControlInOrAfterTrailerCount: number;
  cacheControlInOrAfterTrailerPaths: string[];
}

export function buildReminderCacheDiagnostics(input: ReminderCacheDiagnosticsInput): ReminderCacheDiagnostics {
  const messagesBefore = getMessages(input.payload);
  const messagesAfter = getMessages(input.resultPayload);
  const trailerMessage = input.inserted && messagesAfter ? messagesAfter[messagesAfter.length - 1] : undefined;
  const cacheControlBeforePaths = findCacheControlPaths(messagesBefore ?? input.payload);
  const cacheControlInOrAfterTrailerPaths = trailerMessage ? findCacheControlPaths(trailerMessage, "messages[-1]") : [];
  const sources = uniqueSorted(input.snapshot.reminders.map((reminder) => reminder.source));
  const labels = uniqueSorted(input.snapshot.reminders.map((reminder) => deriveLabel(reminder.source, reminder.label)));

  return {
    event: "reminder_cache_diagnostics",
    timestamp: new Date().toISOString(),
    inserted: input.inserted,
    skippedReason: input.skippedReason,
    messagesBefore: messagesBefore?.length ?? null,
    messagesAfter: messagesAfter?.length ?? null,
    activeReminderCount: input.snapshot.count,
    activeReminderSources: sources,
    activeReminderLabels: labels,
    trailerChars: input.trailer?.length ?? 0,
    trailerHash: input.trailer ? hashString(input.trailer) : null,
    stablePrefixHash: messagesBefore ? hashJson(messagesBefore) : null,
    cacheControlBeforeCount: cacheControlBeforePaths.length,
    cacheControlBeforePaths,
    cacheControlInOrAfterTrailerCount: cacheControlInOrAfterTrailerPaths.length,
    cacheControlInOrAfterTrailerPaths,
  };
}

export function writeReminderCacheDiagnostics(diagnostics: ReminderCacheDiagnostics): void {
  try {
    const path = process.env.PI_REMINDERS_DEBUG_LOG || DEBUG_LOG_PATH;
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, `${JSON.stringify(diagnostics)}\n`, "utf8");
  } catch {
    // Debug logging is best-effort and must not affect provider requests.
  }
}

function getMessages(payload: unknown): unknown[] | null {
  if (!isRecord(payload)) return null;
  return Array.isArray(payload.messages) ? payload.messages : null;
}

function findCacheControlPaths(value: unknown, prefix = "messages"): string[] {
  const paths: string[] = [];
  visit(value, prefix, paths);
  return paths;
}

function visit(value: unknown, path: string, paths: string[]): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => visit(item, `${path}[${index}]`, paths));
    return;
  }

  if (!isRecord(value)) return;

  for (const [key, child] of Object.entries(value)) {
    const childPath = `${path}.${key}`;
    if (key === "cache_control") paths.push(childPath);
    visit(child, childPath, paths);
  }
}

function hashJson(value: unknown): string {
  return hashString(stableStringify(value));
}

function hashString(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function uniqueSorted(values: string[]): string[] {
  return [...new Set(values)].sort((a, b) => a.localeCompare(b));
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null;
}
