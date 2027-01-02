import { DEFAULT_GEMINI_SYSTEM_INSTRUCTION } from "./default-system-instruction.js";
import { DEFAULT_PRIORITIZATION_SYSTEM_INSTRUCTION } from "./default-prioritization-system-instruction.js";
import { STATUS_TEXT } from "./messages.js";

export const FEED_SELECTOR = 'div[componentkey="container-update-list_mainFeed-lazy-container"]';
export const POST_SELECTOR = 'div[role="listitem"]';
export const PROMOTED_LABELS = ["Promoted", "Publicidad"];
export const SUGGESTED_LABELS = ["Suggested", "Sugerido"];
export const RELATIONSHIP_MARKERS = ["1st", "2nd", "3rd+", "Following"];
export const TARGET_COUNT_DEFAULT = 50;
export const TARGET_COUNT_MIN = 1;
export const NO_PROGRESS_LIMIT = 8;
export const STALLED_WAIT_LIMIT = 3;
export const LONG_WAIT_MS = 20000;
export const SCROLL_STEP_MIN = 400;
export const SCROLL_STEP_MAX = 600;
export const SCROLL_DELAY_MIN_MS = 1500;
export const SCROLL_DELAY_MAX_MS = 3500;
export const AI_VALIDATION_SOURCE = "gemini";
export const AI_PRIORITIZATION_SOURCE = "gemini";
export const AI_STATUS = {
  pending: "pending",
  interested: "interested",
  notInterested: "not_interested",
  unknown: "unknown",
  unresolved: "unresolved",
};
export const AI_QUEUE_PHASES = {
  idle: "idle",
  running: "running",
  backingOff: "backing-off",
  completed: "completed",
  failed: "failed",
  cancelled: "cancelled",
  configError: "config-error",
};
export const PRIORITIZATION_QUEUE_PHASES = {
  idle: "idle",
  running: "running",
  backingOff: "backing-off",
  completed: "completed",
  failed: "failed",
  cancelled: "cancelled",
  configError: "config-error",
};
export const AI_RATE_LIMIT = {
  chunkSize: 10,
  defaultBackoffMs: 30000,
  quotaCooldownMs: 120000,
  maxAttempts: 3,
};
export const AI_DEFAULT_CONFIG = {
  enabled: false,
  apiKey: "",
  model: "gemini-3.1-flash-lite",
  systemInstruction: DEFAULT_GEMINI_SYSTEM_INSTRUCTION,
};
export const AI_PRIORITIZATION_DEFAULT_CONFIG = {
  model: AI_DEFAULT_CONFIG.model,
  systemInstruction: DEFAULT_PRIORITIZATION_SYSTEM_INSTRUCTION,
};

export { STATUS_TEXT };

export const RUN_STATES = {
  idle: "idle",
  running: "running",
  stopping: "stopping",
  stopped: "stopped",
  completed: "completed",
  unavailable: "unavailable",
};

export const FULL_RUN_STATES = {
  idle: "idle",
  running: "running",
  stopped: "stopped",
  completed: "completed",
  failed: "failed",
};

export const FULL_RUN_STAGES = {
  idle: "idle",
  crawl: "crawl",
  enrichment: "enrichment",
  ai: "ai",
  prioritization: "prioritization",
};

export const STORAGE_KEYS = {
  items: "collector.items",
  count: "collector.count",
  status: "collector.status",
  lastExportAt: "collector.lastExportAt",
  panelPosition: "collector.panel.position",
  panelMinimized: "collector.panel.minimized",
  authorCache: "collector.author-cache.v1",
  aiConfig: "collector.ai.config",
  aiPrioritizationConfig: "collector.ai-prioritization.config",
};

export const MESSAGE_TYPES = {
  feedReady: "collector/feed-ready",
  newItems: "collector/new-items",
  countUpdated: "collector/count-updated",
  getState: "collector/get-state",
  resetDebugRequest: "collector/reset-debug-request",
  setTargetRequest: "collector/set-target-request",
  startRequest: "collector/start-request",
  stopRequest: "collector/stop-request",
  fullRunStartRequest: "collector/full-run-start-request",
  fullRunResumeRequest: "collector/full-run-resume-request",
  crawlerCommand: "collector/crawler-command",
  crawlerProgress: "collector/crawler-progress",
  log: "collector/log",
  downloadResultRequest: "collector/download-result-request",
  enrichmentStartRequest: "collector/enrichment-start-request",
  exportRawRequest: "collector/export-raw-request",
  exportEnrichedRequest: "collector/export-enriched-request",
  exportPreviewRequest: "collector/export-preview-request",
  debugIgnoredSamplesRequest: "collector/debug-ignored-samples-request",
  debugFeedDumpRequest: "collector/debug-feed-dump-request",
  enrichmentCancelRequest: "collector/enrichment-cancel-request",
  aiValidationStartRequest: "collector/ai-validation-start-request",
  aiValidationCancelRequest: "collector/ai-validation-cancel-request",
  aiPrioritizationStartRequest: "collector/ai-prioritization-start-request",
  aiPrioritizationCancelRequest: "collector/ai-prioritization-cancel-request",
  profileExtractRequest: "collector/profile-extract-request",
  exportResult: "collector/export-result",
  getAiConfig: "collector/get-ai-config",
  setAiConfig: "collector/set-ai-config",
  getAiPrioritizationConfig: "collector/get-ai-prioritization-config",
  setAiPrioritizationConfig: "collector/set-ai-prioritization-config",
  aiStatusUpdated: "collector/ai-status-updated",
  aiActivity: "collector/ai-activity",
};

export const ENRICHMENT_STATES = {
  idle: "idle",
  running: "running",
  completed: "completed",
  failed: "failed",
  cancelled: "cancelled",
};

