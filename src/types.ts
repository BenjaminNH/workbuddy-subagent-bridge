export type BackendKind = "acp" | "cli";

export type TaskStatus =
  | "created"
  | "running"
  | "awaiting_review"
  | "changes_requested"
  | "completed"
  | "failed"
  | "cancelled"
  | "uncertain";

export type PermissionMode =
  | "plan"
  | "default"
  | "acceptEdits"
  | "auto"
  | "dontAsk"
  | "bypassPermissions"
  | "fullAccess";

export interface TaskRecord {
  taskId: string;
  sessionId?: string;
  backend: BackendKind;
  cwd: string;
  modelId?: string;
  permissionMode: PermissionMode;
  reasoningEffort?: string;
  reasoningEffortSource?: "explicit" | "environment";
  contextWindow?: number;
  contextWindowSource?: "explicit" | "environment";
  status: TaskStatus;
  acceptanceCriteria?: string;
  createdAt: string;
  updatedAt: string;
  lastError?: string;
  pendingPermissions?: PermissionRequestRecord[];
  submitted: boolean;
}

export interface PermissionRequestRecord {
  requestId: string;
  method: string;
  params: unknown;
  createdAt: string;
}

export interface ModelInfo {
  modelId: string;
  name: string;
  description?: string | null;
  credits?: string;
  maxInputTokens?: number;
  supportsImages?: boolean;
  supportsReasoning?: boolean;
  isDefault?: boolean;
  source?: string;
  fetchedAt?: string;
}

export interface SessionStartInput {
  cwd: string;
  prompt: string;
  modelId?: string;
  permissionMode?: PermissionMode;
  reasoningEffort?: string;
  contextWindow?: number;
  acceptanceCriteria?: string;
  backend?: "auto" | BackendKind;
  waitForCompletion?: boolean;
}

export interface SessionMessageInput {
  taskId: string;
  message: string;
}

export interface SessionResult {
  task: TaskRecord;
  text: string;
  updates: unknown[];
}

export type TraceEventType = "tool_call" | "tool_result" | "assistant_text" | "error";

export interface TraceEvent {
  timestamp: string;
  type: TraceEventType;
  toolName?: string;
  callId?: string;
  summary: string;
  status?: string;
  durationMs?: number;
  filePath?: string;
  source?: "memory" | "disk";
}

export interface TraceUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheHitRate: number;
  apiCalls: number;
  contextTokens?: number;
}

export interface ModelPricingInfo {
  modelId?: string;
  modelName?: string;
  creditsMultiplier?: string;
  note: string;
}

export interface TraceToolDigest {
  timestamp: string;
  type: "tool_call" | "tool_result" | "error";
  toolName?: string;
  summary: string;
  status?: string;
  durationMs?: number;
}

export interface ProgressSummary {
  elapsedMs: number;
  latestAction: string;
  recentTools: TraceToolDigest[];
  possiblyStalled: boolean;
  stallHint?: string;
}

export interface ReportTraceSummary {
  elapsedMs: number;
  toolCalls: number;
  filesTouched: string[];
  usage: TraceUsage;
}

export interface SessionTraceOptions {
  limit?: number;
  includeText?: boolean;
}

export interface SessionTraceResult {
  taskId: string;
  sessionId: string | null;
  status: TaskStatus;
  modelId?: string;
  elapsedMs: number;
  filesTouched: string[];
  usage: TraceUsage;
  modelPricing: ModelPricingInfo;
  events: TraceEvent[];
}
