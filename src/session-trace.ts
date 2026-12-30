import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { readFullModelCatalog, readLiveModelCatalog } from "./model-catalog.js";
import type {
  ModelInfo,
  ModelPricingInfo,
  ProgressSummary,
  ReportTraceSummary,
  TaskRecord,
  TraceEvent,
  TraceToolDigest,
  TraceUsage
} from "./types.js";
import { isRecord } from "./utils.js";

export const MAX_SUMMARY_LENGTH = 200;
export const DEFAULT_TRACE_LIMIT = 30;
export const MAX_TRACE_LIMIT = 100;
export const MAX_MEMORY_TRACE_EVENTS = 200;

const PERMISSION_STALL_MS = 60_000;
const RUNNING_STALL_MS = 120_000;

const MUTATING_FILE_TOOLS = new Set([
  "write",
  "edit",
  "multiedit",
  "notebookedit",
  "createfile",
  "writefile",
  "editfile",
  "replacefile",
  "replaceinfile",
  "savefile",
  "patch",
  "applypatch",
  "strreplace",
  "filewrite",
  "fileedit"
]);

const FILE_PATH_KEYS = ["file_path", "filePath", "path", "target_file", "targetFile", "notebook_path", "notebookPath"];

export interface ParsedSessionTrace {
  events: TraceEvent[];
  filesTouched: string[];
  usage: TraceUsage;
  lastEventMs: number | null;
}

export interface DiskSessionTrace extends ParsedSessionTrace {
  logPath: string | null;
  mtimeMs: number | null;
}

export interface FindSessionLogOptions {
  projectRoots?: readonly string[];
  env?: NodeJS.ProcessEnv;
}

interface DiskTraceCacheEntry {
  mtimeMs: number;
  size: number;
  trace: ParsedSessionTrace;
}

const diskTraceCache = new Map<string, DiskTraceCacheEntry>();
const MAX_DATE_MS = 8_640_000_000_000_000;

export function clearSessionTraceCache(): void {
  diskTraceCache.clear();
}

export function emptyTraceUsage(): TraceUsage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheHitRate: 0,
    apiCalls: 0
  };
}

export function computeCacheHitRate(inputTokens: number, cacheReadTokens: number): number {
  if (!Number.isFinite(inputTokens) || !Number.isFinite(cacheReadTokens) || inputTokens <= 0) return 0;
  return Math.min(1, Math.max(0, cacheReadTokens / inputTokens));
}

export function defaultSessionProjectRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  const home = env.USERPROFILE?.trim() || env.HOME?.trim() || homedir();
  const roots: string[] = [join(home, ".codebuddy", "projects")];
  const explicitWorkbuddyData = env.WORKBUDDY_DATA_DIR?.trim();
  if (explicitWorkbuddyData) roots.push(join(explicitWorkbuddyData, "projects"));
  const defaultWorkbuddyProjects = join(home, ".workbuddy", "projects");
  if (!roots.includes(defaultWorkbuddyProjects)) roots.push(defaultWorkbuddyProjects);
  return roots;
}

function isSafeSessionId(sessionId: string): boolean {
  const trimmed = sessionId.trim();
  return trimmed.length > 0 && !trimmed.includes("/") && !trimmed.includes("\\") && !trimmed.includes("..");
}

export async function findSessionLogPath(
  sessionId: string | undefined,
  options: FindSessionLogOptions = {}
): Promise<string | null> {
  if (!sessionId || !isSafeSessionId(sessionId)) return null;
  const targetName = `${sessionId.trim()}.jsonl`;
  const roots = options.projectRoots ?? defaultSessionProjectRoots(options.env);

  let bestPath: string | null = null;
  let bestMtimeMs = -1;

  for (const root of roots) {
    let entries;
    try {
      entries = await readdir(root, { withFileTypes: true });
    } catch {
      continue;
    }

    const directCandidate = join(root, targetName);
    try {
      const info = await stat(directCandidate);
      if (info.isFile() && info.mtimeMs > bestMtimeMs) {
        bestPath = directCandidate;
        bestMtimeMs = info.mtimeMs;
      }
    } catch {
      // Missing candidate files are skipped.
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const candidate = join(root, entry.name, targetName);
      try {
        const info = await stat(candidate);
        if (info.isFile() && info.mtimeMs > bestMtimeMs) {
          bestPath = candidate;
          bestMtimeMs = info.mtimeMs;
        }
      } catch {
        // The log may be rotated between readdir and stat.
      }
    }
    if (bestPath) return bestPath;
  }

  return bestPath;
}

export function redactSensitiveText(text: string): string {
  return text
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [REDACTED]")
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[REDACTED_JWT]")
    .replace(
      /\b(CODEBUDDY_AUTH_TOKEN|ACCESS_TOKEN|REFRESH_TOKEN|API_KEY|SECRET_KEY|PASSWORD|AUTH_TOKEN)\s*([:=])\s*(['"]?)[^\s'",;}{]+(\3)/gi,
      "$1$2[REDACTED]"
    )
    .replace(
      /"(accessToken|refreshToken|apiKey|api_key|password|secret|token)"\s*:\s*"[^"]+"/gi,
      '"$1":"[REDACTED]"'
    );
}

export function redactAndTruncate(text: string, maxLength = MAX_SUMMARY_LENGTH): string {
  const normalized = redactSensitiveText(text).replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLength) return normalized;
  if (maxLength <= 3) return normalized.slice(0, maxLength);
  return `${normalized.slice(0, maxLength - 3)}...`;
}

function parseArgumentsObject(rawArgs: unknown): Record<string, unknown> | null {
  if (isRecord(rawArgs)) return rawArgs;
  if (typeof rawArgs === "string" && rawArgs.trim().startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(rawArgs);
      if (isRecord(parsed)) return parsed;
    } catch {
      return null;
    }
  }
  return null;
}

export function extractTouchedFilePath(toolName: string | undefined, rawArgs: unknown): string | undefined {
  if (!toolName) return undefined;
  const normalizedTool = toolName.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (!MUTATING_FILE_TOOLS.has(normalizedTool)) return undefined;
  const args = parseArgumentsObject(rawArgs);
  if (!args) return undefined;
  for (const key of FILE_PATH_KEYS) {
    const value = args[key];
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return undefined;
}

export function summarizeToolInput(
  toolName: string | undefined,
  rawArgs: unknown,
  displayText?: string
): string {
  const args = parseArgumentsObject(rawArgs);
  const lower = (toolName ?? "").toLowerCase();

  if (args) {
    if (typeof args.command === "string" && args.command.trim()) {
      return redactAndTruncate(args.command);
    }
    for (const key of FILE_PATH_KEYS) {
      const filePath = args[key];
      if (typeof filePath === "string" && filePath.trim()) {
        if (typeof args.pattern === "string" && args.pattern.trim()) {
          return redactAndTruncate(`${filePath.trim()} (pattern: ${args.pattern.trim()})`);
        }
        return redactAndTruncate(filePath.trim());
      }
    }
    if (typeof args.url === "string" && args.url.trim()) {
      return redactAndTruncate(args.url);
    }
    if (typeof args.query === "string" && args.query.trim()) {
      return redactAndTruncate(args.query);
    }
    if (typeof args.pattern === "string" && args.pattern.trim()) {
      return redactAndTruncate(args.pattern);
    }
  }

  if (typeof displayText === "string" && displayText.trim()) {
    return redactAndTruncate(displayText);
  }

  if (args) {
    const compact: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(args)) {
      if (typeof value === "string" && value.length > MAX_SUMMARY_LENGTH) {
        compact[key] = `${value.slice(0, 80)}...`;
      } else {
        compact[key] = value;
      }
    }
    const serialized = JSON.stringify(compact);
    if (serialized && serialized !== "{}") return redactAndTruncate(serialized);
  }

  if (typeof rawArgs === "string" && rawArgs.trim()) {
    return redactAndTruncate(rawArgs);
  }

  return lower ? `${toolName}` : "";
}

function summarizeToolOutput(output: unknown, status?: string): string {
  if (typeof output === "string" && output.trim()) {
    return redactAndTruncate(output);
  }
  if (isRecord(output)) {
    if (typeof output.text === "string" && output.text.trim()) {
      return redactAndTruncate(output.text);
    }
    if (typeof output.content === "string" && output.content.trim()) {
      return redactAndTruncate(output.content);
    }
    if (typeof output.error === "string" && output.error.trim()) {
      return redactAndTruncate(output.error);
    }
  }
  if (Array.isArray(output)) {
    const pieces = output
      .map((item) => {
        if (typeof item === "string") return item;
        if (!isRecord(item)) return "";
        if (typeof item.text === "string") return item.text;
        if (isRecord(item.content) && typeof item.content.text === "string") return item.content.text;
        return "";
      })
      .filter(Boolean);
    if (pieces.length) return redactAndTruncate(pieces.join(" "));
  }
  return status ? `status: ${status}` : "completed";
}

function toTimestampMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.abs(value) <= MAX_DATE_MS ? value : null;
  }
  if (typeof value === "string" && value.trim()) {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) {
      const asNumber = Number(trimmed);
      return Number.isFinite(asNumber) && Math.abs(asNumber) <= MAX_DATE_MS ? asNumber : null;
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) && Math.abs(parsed) <= MAX_DATE_MS ? parsed : null;
  }
  return null;
}

function formatTimestamp(ms: number | null, fallbackIso: string): string {
  if (ms === null || !Number.isFinite(ms) || Math.abs(ms) > MAX_DATE_MS) return fallbackIso;
  try {
    return new Date(ms).toISOString();
  } catch {
    return fallbackIso;
  }
}

function toNonNegativeNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

interface RawUsageNumbers {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
}

function extractUsageNumbers(entry: Record<string, unknown>): RawUsageNumbers | null {
  const providerData = isRecord(entry.providerData) ? entry.providerData : undefined;
  const message = isRecord(entry.message) ? entry.message : undefined;
  const primary = isRecord(message?.usage)
    ? message.usage
    : isRecord(entry.usage)
      ? entry.usage
      : undefined;
  const rawUsage = isRecord(providerData?.rawUsage) ? providerData.rawUsage : undefined;
  const providerUsage = isRecord(providerData?.usage) ? providerData.usage : undefined;

  const source = primary ?? rawUsage ?? providerUsage;
  if (!source) return null;

  const inputTokens =
    toNonNegativeNumber(source.input_tokens) ??
    toNonNegativeNumber(source.prompt_tokens) ??
    toNonNegativeNumber(source.inputTokens) ??
    0;
  const outputTokens =
    toNonNegativeNumber(source.output_tokens) ??
    toNonNegativeNumber(source.completion_tokens) ??
    toNonNegativeNumber(source.outputTokens) ??
    0;

  let cacheReadTokens = toNonNegativeNumber(source.cache_read_input_tokens);
  if (cacheReadTokens === undefined || (cacheReadTokens === 0 && source === rawUsage)) {
    const promptCacheHit = toNonNegativeNumber(source.prompt_cache_hit_tokens);
    const promptDetails = isRecord(source.prompt_tokens_details) ? source.prompt_tokens_details : undefined;
    const detailCached = toNonNegativeNumber(promptDetails?.cached_tokens);
    const directCacheRead = toNonNegativeNumber(source.cacheReadTokens);
    cacheReadTokens = promptCacheHit ?? detailCached ?? directCacheRead ?? cacheReadTokens ?? 0;
  }

  if (inputTokens === 0 && outputTokens === 0 && cacheReadTokens === 0) return null;
  return { inputTokens, outputTokens, cacheReadTokens };
}

function usageDedupKeys(entry: Record<string, unknown>, numbers: RawUsageNumbers): string[] {
  const providerData = isRecord(entry.providerData) ? entry.providerData : undefined;
  const message = isRecord(entry.message) ? entry.message : undefined;
  const ids = new Set<string>();
  const addId = (value: unknown): void => {
    if (typeof value !== "string") return;
    const trimmed = value.trim();
    if (trimmed) ids.add(trimmed);
  };
  addId(providerData?.messageId);
  addId(message?.id);
  addId(entry.messageId);
  if (entry.type === "message") addId(entry.id);
  if (ids.size > 0) return [...ids].map((id) => `id:${id}`);
  const callId = [providerData?.callId, entry.callId, message?.callId, entry.toolCallId, message?.toolCallId]
    .find((value): value is string => typeof value === "string" && value.trim().length > 0)
    ?.trim();
  if (callId) return [`call:${callId}`];
  const role = typeof message?.role === "string"
    ? message.role
    : typeof entry.role === "string"
      ? entry.role
      : null;
  const content = message?.content ?? entry.content ?? null;
  const fallback = createHash("sha1")
    .update(JSON.stringify({ type: entry.type ?? null, role, content, numbers }))
    .digest("hex");
  return [`fallback:${fallback}`];
}

function extractVisibleAssistantText(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => {
      if (!isRecord(block)) return "";
      const type = typeof block.type === "string" ? block.type : "";
      if (type !== "output_text" && type !== "text") return "";
      return typeof block.text === "string" ? block.text : "";
    })
    .filter(Boolean)
    .join(" ")
    .trim();
}

function isFailedToolResult(entry: Record<string, unknown>): boolean {
  if (entry.is_error === true || entry.isError === true) return true;
  const status = typeof entry.status === "string" ? entry.status.toLowerCase() : "";
  if (status === "failed" || status === "error" || status === "cancelled" || status === "canceled") return true;
  const providerData = isRecord(entry.providerData) ? entry.providerData : undefined;
  const toolResult = isRecord(providerData?.toolResult) ? providerData.toolResult : undefined;
  const rawResponse = isRecord(toolResult?.rawResponse) ? toolResult.rawResponse : undefined;
  if (typeof rawResponse?.exitCode === "number" && rawResponse.exitCode !== 0) return true;
  if (rawResponse?.sandboxDenied === true || rawResponse?.interrupted === true) return true;
  return false;
}

export function parseSessionJsonl(content: string): ParsedSessionTrace {
  const events: TraceEvent[] = [];
  const touched = new Set<string>();
  const callTimestamps = new Map<string, number>();
  const callToolNames = new Map<string, string>();
  const seenUsageKeys = new Set<string>();

  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let apiCalls = 0;
  let contextTokens: number | undefined;
  let lastEventMs: number | null = null;
  const fallbackIso = new Date(0).toISOString();

  const recordUsage = (entry: Record<string, unknown>): void => {
    const numbers = extractUsageNumbers(entry);
    if (!numbers) return;
    const dedupKeys = usageDedupKeys(entry, numbers);
    const duplicate = dedupKeys.some((key) => seenUsageKeys.has(key));
    for (const key of dedupKeys) seenUsageKeys.add(key);
    if (duplicate) return;
    inputTokens += numbers.inputTokens;
    outputTokens += numbers.outputTokens;
    cacheReadTokens += numbers.cacheReadTokens;
    apiCalls += 1;
  };

  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isRecord(parsed)) continue;

    const type = typeof parsed.type === "string" ? parsed.type : "";
    if (type === "reasoning" || type === "thinking" || type === "thought") continue;

    const tsMs =
      toTimestampMs(parsed.timestamp) ??
      toTimestampMs(parsed.ts) ??
      toTimestampMs(parsed.createdAt);
    if (tsMs !== null && (lastEventMs === null || tsMs > lastEventMs)) {
      lastEventMs = tsMs;
    }
    const timestamp = formatTimestamp(tsMs, fallbackIso);

    if (type === "context-usage") {
      const ctx = toNonNegativeNumber(parsed.contextTokens);
      if (ctx !== undefined) contextTokens = ctx;
      continue;
    }

    recordUsage(parsed);

    if (type === "function_call") {
      const toolName = typeof parsed.name === "string" ? parsed.name : undefined;
      const callId = typeof parsed.callId === "string"
        ? parsed.callId
        : typeof parsed.call_id === "string"
          ? parsed.call_id
          : typeof parsed.id === "string"
            ? parsed.id
            : undefined;
      const providerData = isRecord(parsed.providerData) ? parsed.providerData : undefined;
      const displayText = typeof providerData?.argumentsDisplayText === "string" ? providerData.argumentsDisplayText : undefined;
      const rawArgs = parsed.arguments ?? parsed.input;
      const filePath = extractTouchedFilePath(toolName, rawArgs);
      if (filePath) touched.add(filePath);
      if (callId && tsMs !== null) callTimestamps.set(callId, tsMs);
      if (callId && toolName) callToolNames.set(callId, toolName);
      events.push({
        timestamp,
        type: "tool_call",
        toolName,
        callId,
        summary: summarizeToolInput(toolName, rawArgs, displayText),
        status: typeof parsed.status === "string" ? parsed.status : undefined,
        filePath,
        source: "disk"
      });
      continue;
    }

    if (type === "function_call_result" || type === "function_call_output") {
      const callId = typeof parsed.callId === "string"
        ? parsed.callId
        : typeof parsed.call_id === "string"
          ? parsed.call_id
          : undefined;
      const toolName = (typeof parsed.name === "string" ? parsed.name : undefined) ?? (callId ? callToolNames.get(callId) : undefined);
      const startMs = callId ? callTimestamps.get(callId) : undefined;
      const durationMs = startMs !== null && startMs !== undefined && tsMs !== null ? Math.max(0, tsMs - startMs) : undefined;
      const failed = isFailedToolResult(parsed);
      const status = typeof parsed.status === "string" ? parsed.status : failed ? "failed" : "completed";
      const providerData = isRecord(parsed.providerData) ? parsed.providerData : undefined;
      const toolResult = isRecord(providerData?.toolResult) ? providerData.toolResult : undefined;
      const output = parsed.output ?? toolResult?.content ?? parsed.content;
      events.push({
        timestamp,
        type: failed ? "error" : "tool_result",
        toolName,
        callId,
        summary: summarizeToolOutput(output, status),
        status: failed ? "failed" : status,
        durationMs,
        source: "disk"
      });
      continue;
    }

    if (type === "error") {
      const msg = typeof parsed.message === "string"
        ? parsed.message
        : typeof parsed.error === "string"
          ? parsed.error
          : isRecord(parsed.error) && typeof parsed.error.message === "string"
            ? parsed.error.message
            : "Unknown error";
      events.push({
        timestamp,
        type: "error",
        summary: redactAndTruncate(msg),
        status: "failed",
        source: "disk"
      });
      continue;
    }

    if (type === "message") {
      const role = typeof parsed.role === "string"
        ? parsed.role
        : isRecord(parsed.message) && typeof parsed.message.role === "string"
          ? parsed.message.role
          : "";
      const contentField = parsed.content ?? (isRecord(parsed.message) ? parsed.message.content : undefined);

      if (Array.isArray(contentField)) {
        for (const block of contentField) {
          if (!isRecord(block)) continue;
          if (block.type === "tool_use") {
            const toolName = typeof block.name === "string" ? block.name : undefined;
            const callId = typeof block.id === "string" ? block.id : undefined;
            const filePath = extractTouchedFilePath(toolName, block.input);
            if (filePath) touched.add(filePath);
            if (callId && tsMs !== null) callTimestamps.set(callId, tsMs);
            if (callId && toolName) callToolNames.set(callId, toolName);
            events.push({
              timestamp,
              type: "tool_call",
              toolName,
              callId,
              summary: summarizeToolInput(toolName, block.input),
              filePath,
              source: "disk"
            });
          } else if (block.type === "tool_result") {
            const callId = typeof block.tool_use_id === "string" ? block.tool_use_id : undefined;
            const toolName = callId ? callToolNames.get(callId) : undefined;
            const startMs = callId ? callTimestamps.get(callId) : undefined;
            const durationMs = startMs !== null && startMs !== undefined && tsMs !== null ? Math.max(0, tsMs - startMs) : undefined;
            const failed = block.is_error === true;
            events.push({
              timestamp,
              type: failed ? "error" : "tool_result",
              toolName,
              callId,
              summary: summarizeToolOutput(block.content, failed ? "failed" : "completed"),
              status: failed ? "failed" : "completed",
              durationMs,
              source: "disk"
            });
          }
        }
      }

      if (role === "assistant") {
        const text = extractVisibleAssistantText(contentField);
        if (text) {
          events.push({
            timestamp,
            type: "assistant_text",
            summary: redactAndTruncate(text),
            source: "disk"
          });
        }
      }
    }
  }

  const usage: TraceUsage = {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheHitRate: computeCacheHitRate(inputTokens, cacheReadTokens),
    apiCalls,
    ...(contextTokens !== undefined ? { contextTokens } : {})
  };

  return {
    events,
    filesTouched: [...touched],
    usage,
    lastEventMs
  };
}

export async function readSessionTraceFromDisk(
  sessionId: string | undefined,
  options: FindSessionLogOptions = {}
): Promise<DiskSessionTrace> {
  const logPath = await findSessionLogPath(sessionId, options);
  if (!logPath) {
    return {
      logPath: null,
      mtimeMs: null,
      events: [],
      filesTouched: [],
      usage: emptyTraceUsage(),
      lastEventMs: null
    };
  }
  let info;
  try {
    info = await stat(logPath);
  } catch {
    diskTraceCache.delete(logPath);
    return {
      logPath,
      mtimeMs: null,
      events: [],
      filesTouched: [],
      usage: emptyTraceUsage(),
      lastEventMs: null
    };
  }
  if (!info.isFile()) {
    diskTraceCache.delete(logPath);
    return {
      logPath,
      mtimeMs: null,
      events: [],
      filesTouched: [],
      usage: emptyTraceUsage(),
      lastEventMs: null
    };
  }
  const cached = diskTraceCache.get(logPath);
  if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
    return {
      logPath,
      mtimeMs: info.mtimeMs,
      ...cached.trace
    };
  }
  try {
    const content = await readFile(logPath, "utf8");
    const parsed = parseSessionJsonl(content);
    diskTraceCache.set(logPath, {
      mtimeMs: info.mtimeMs,
      size: info.size,
      trace: parsed
    });
    return {
      logPath,
      mtimeMs: info.mtimeMs,
      ...parsed
    };
  } catch {
    diskTraceCache.delete(logPath);
    return {
      logPath,
      mtimeMs: null,
      events: [],
      filesTouched: [],
      usage: emptyTraceUsage(),
      lastEventMs: null
    };
  }
}

export function mergeTraceSnapshots(
  memory: ParsedSessionTrace | undefined,
  disk: DiskSessionTrace
): ParsedSessionTrace {
  if (!memory || (memory.events.length === 0 && memory.filesTouched.length === 0 && memory.usage.apiCalls === 0 && memory.usage.contextTokens === undefined)) {
    return {
      events: disk.events,
      filesTouched: disk.filesTouched,
      usage: {
        ...disk.usage,
        cacheHitRate: computeCacheHitRate(disk.usage.inputTokens, disk.usage.cacheReadTokens)
      },
      lastEventMs: disk.lastEventMs ?? disk.mtimeMs
    };
  }

  const diskToolCallIds = new Set<string>();
  const diskToolResultIds = new Set<string>();
  let latestDiskAssistantMs = -1;

  for (const event of disk.events) {
    if (event.callId) {
      if (event.type === "tool_call") diskToolCallIds.add(event.callId);
      if (event.type === "tool_result" || event.type === "error") diskToolResultIds.add(event.callId);
    }
    if (event.type === "assistant_text") {
      const ms = Date.parse(event.timestamp);
      if (Number.isFinite(ms) && ms > latestDiskAssistantMs) latestDiskAssistantMs = ms;
    }
  }

  const mergedEvents: TraceEvent[] = [...disk.events];
  for (const event of memory.events) {
    if (event.type === "tool_call" && event.callId && diskToolCallIds.has(event.callId)) continue;
    if ((event.type === "tool_result" || event.type === "error") && event.callId && diskToolResultIds.has(event.callId)) continue;
    if (event.type === "assistant_text" && disk.events.length > 0) {
      const ms = Date.parse(event.timestamp);
      if (Number.isFinite(ms) && latestDiskAssistantMs >= 0 && ms <= latestDiskAssistantMs + 1000) continue;
    }
    mergedEvents.push(event);
  }

  mergedEvents.sort((a, b) => {
    const aMs = Date.parse(a.timestamp);
    const bMs = Date.parse(b.timestamp);
    if (!Number.isFinite(aMs) || !Number.isFinite(bMs)) return 0;
    return aMs - bMs;
  });

  const touched = new Set<string>([...disk.filesTouched, ...memory.filesTouched]);

  const useDiskUsage = disk.usage.apiCalls > 0;
  const baseUsage = useDiskUsage ? disk.usage : memory.usage;
  const contextTokens = memory.usage.contextTokens ?? disk.usage.contextTokens;
  const usage: TraceUsage = {
    inputTokens: baseUsage.inputTokens,
    outputTokens: baseUsage.outputTokens,
    cacheReadTokens: baseUsage.cacheReadTokens,
    cacheHitRate: computeCacheHitRate(baseUsage.inputTokens, baseUsage.cacheReadTokens),
    apiCalls: baseUsage.apiCalls,
    ...(contextTokens !== undefined ? { contextTokens } : {})
  };

  const candidates = [disk.lastEventMs, disk.mtimeMs, memory.lastEventMs].filter(
    (v): v is number => typeof v === "number" && Number.isFinite(v)
  );
  const lastEventMs = candidates.length ? Math.max(...candidates) : null;

  return {
    events: mergedEvents,
    filesTouched: [...touched],
    usage,
    lastEventMs
  };
}

export async function resolveModelPricing(
  modelId: string | undefined,
  productConfigPath: string | null
): Promise<ModelPricingInfo> {
  if (!modelId) {
    return {
      note: "未指定 modelId，无法匹配模型积分倍率（仅供参考，非官方账户积分余额）。"
    };
  }
  let matched: ModelInfo | undefined;
  if (productConfigPath) {
    try {
      const full = await readFullModelCatalog(productConfigPath);
      matched = full.find((item) => item.modelId === modelId);
      if (!matched) {
        const live = await readLiveModelCatalog(productConfigPath);
        matched = live.find((item) => item.modelId === modelId);
      }
    } catch {
      // Pricing is optional.
    }
  }
  if (matched?.credits) {
    return {
      modelId,
      modelName: matched.name,
      creditsMultiplier: matched.credits,
      note: `本地模型目录标注的积分参考倍率为 ${matched.credits}（仅供参考，非官方账户积分余额）。`
    };
  }
  return {
    modelId,
    ...(matched?.name ? { modelName: matched.name } : {}),
    note: "本地模型目录中未找到该模型的积分倍率配置（仅供参考，非官方账户积分余额）。"
  };
}

export function computeElapsedMs(task: TaskRecord, nowMs = Date.now()): number {
  const startMs = Date.parse(task.createdAt);
  if (!Number.isFinite(startMs)) return 0;
  const endMs = task.status === "running" || task.status === "created"
    ? nowMs
    : Date.parse(task.updatedAt);
  if (!Number.isFinite(endMs)) return 0;
  return Math.max(0, endMs - startMs);
}

function summarizePendingPermission(task: TaskRecord): string | null {
  const pending = task.pendingPermissions?.[0];
  if (!pending) return null;
  const params = isRecord(pending.params) ? pending.params : undefined;
  const toolCall = isRecord(params?.toolCall) ? params.toolCall : undefined;
  const meta = isRecord(toolCall?._meta) ? toolCall._meta : undefined;
  const toolName =
    (typeof meta?.["codebuddy.ai/toolName"] === "string" ? meta["codebuddy.ai/toolName"] : undefined) ??
    (typeof params?.tool === "string" ? params.tool : "tool");
  const rawInput = toolCall?.rawInput ?? toolCall?.input ?? params?.command;
  const summary = summarizeToolInput(toolName, rawInput);
  return summary ? `Waiting for permission: ${toolName} (${summary})` : `Waiting for permission: ${toolName}`;
}

export function buildProgressSummary(
  task: TaskRecord,
  trace: ParsedSessionTrace,
  nowMs = Date.now()
): ProgressSummary {
  const elapsedMs = computeElapsedMs(task, nowMs);
  const toolEvents = trace.events.filter(
    (event): event is TraceEvent & { type: "tool_call" | "tool_result" | "error" } =>
      event.type === "tool_call" || event.type === "tool_result" || event.type === "error"
  );
  const recentTools: TraceToolDigest[] = toolEvents.slice(-5).map((event) => ({
    timestamp: event.timestamp,
    type: event.type,
    ...(event.toolName ? { toolName: event.toolName } : {}),
    summary: event.summary,
    ...(event.status ? { status: event.status } : {}),
    ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {})
  }));

  let latestAction: string;
  const pendingDescription = summarizePendingPermission(task);
  if (pendingDescription) {
    latestAction = pendingDescription;
  } else if (toolEvents.length > 0) {
    const last = toolEvents[toolEvents.length - 1]!;
    const label = last.toolName ? `${last.type}:${last.toolName}` : last.type;
    latestAction = redactAndTruncate(`${label} - ${last.summary}`);
  } else if (trace.events.length > 0) {
    const last = trace.events[trace.events.length - 1]!;
    latestAction = redactAndTruncate(`${last.type} - ${last.summary}`);
  } else {
    latestAction = `status: ${task.status}`;
  }

  let possiblyStalled = false;
  let stallHint: string | undefined;
  if (task.status === "running") {
    const firstPending = task.pendingPermissions?.[0];
    if (firstPending) {
      const waitMs = Math.max(0, nowMs - Date.parse(firstPending.createdAt));
      if (Number.isFinite(waitMs) && waitMs >= PERMISSION_STALL_MS) {
        possiblyStalled = true;
        stallHint = `Task has been waiting ${Math.round(waitMs / 1000)}s for permission reply (requestId=${firstPending.requestId}); call workbuddy_session_permission_reply to proceed.`;
      }
    } else {
      const updatedMs = Date.parse(task.updatedAt);
      const lastActivity = Math.max(
        Number.isFinite(updatedMs) ? updatedMs : 0,
        trace.lastEventMs ?? 0
      );
      const idleMs = lastActivity > 0 ? Math.max(0, nowMs - lastActivity) : 0;
      if (idleMs >= RUNNING_STALL_MS) {
        possiblyStalled = true;
        stallHint = `No tool or session activity observed for ${Math.round(idleMs / 1000)}s; the task may be stalled or waiting on a long-running command.`;
      }
    }
  }

  return {
    elapsedMs,
    latestAction,
    recentTools,
    possiblyStalled,
    ...(stallHint ? { stallHint } : {})
  };
}

export function buildReportTraceSummary(
  task: TaskRecord,
  trace: ParsedSessionTrace,
  nowMs = Date.now()
): ReportTraceSummary {
  const toolCalls = trace.events.filter((event) => event.type === "tool_call").length;
  return {
    elapsedMs: computeElapsedMs(task, nowMs),
    toolCalls,
    filesTouched: trace.filesTouched,
    usage: trace.usage
  };
}
