import {
  AI_QUEUE_PHASES,
  AI_RATE_LIMIT,
  AI_STATUS,
  ENRICHMENT_STATES,
  FULL_RUN_STAGES,
  FULL_RUN_STATES,
  MESSAGE_TYPES,
  NO_PROGRESS_LIMIT,
  PRIORITIZATION_QUEUE_PHASES,
  RUN_STATES,
  STALLED_WAIT_LIMIT,
  STORAGE_KEYS,
} from "../shared/constants.js";
import { COPY_TEXT } from "../shared/messages.js";
import {
  buildAuthorCacheKey,
  buildAuthorSignalPatch,
  normalizeAuthorName,
} from "../shared/author-weight.js";
import { hasCacheableAuthorSignals, isEmptyAuthorCacheEntry } from "../shared/author-cache.js";
import {
  buildResultFilename,
  serializeExportItems,
  toEnrichedExportItem,
  toRawExportItem,
} from "../shared/export.js";
import {
  buildValidationResult,
  getAiConfig,
  getAiConfigError,
  getAiPrioritizationConfig,
  getAiPrioritizationConfigError,
  getRetryDelayMs,
  saveAiConfig,
  prioritizeInterestedPostsBulk,
  saveAiPrioritizationConfig,
  shouldRetryGeminiError,
  validatePostsInterestBulk,
} from "./gemini.js";
import {
  applyCrawlerProgress,
  applyRankingBatch,
  appendIgnoredSamples,
  cancelEnrichment,
  clearTabState,
  clearRankings,
  completeEnrichment,
  ensureHydratedState,
  failEnrichment,
  finalizeStopCrawler,
  getAiValidationEligibleItems,
  getAiValidationItemsByFingerprint,
  getAiPrioritizationEligibleItems,
  getEnrichedItems,
  getLatestResultItems,
  getSerializableState,
  markFeedReady,
  mergeNewItems,
  persistState,
  resetAiValidationStatuses,
  resetDebugState,
  requestStopCrawler,
  setAiQueueState,
  setPrioritizationQueueState,
  setFullRunState,
  setTargetCount,
  syncEnrichedItems,
  startEnrichment,
  startCrawler,
  updateEnrichmentProgress,
  updateInterestValidationBatch,
} from "../shared/state.js";

const activeEnrichments = new Map();
const activeAiValidationRuns = new Map();
const activeAiPrioritizationRuns = new Map();
const activeFullRuns = new Map();
const AI_RETRY_ALARM_PREFIX = "collector.ai.retry.";
const PRIORITIZATION_RETRY_ALARM_PREFIX = "collector.ai-prioritization.retry.";
const FULL_RUN_POLL_MS = 500;

chrome.tabs.onRemoved.addListener((tabId) => {
  void clearTabState(tabId);
});

chrome.runtime.onInstalled.addListener(() => {
  void clearLegacyLocalState();
});

chrome.runtime.onStartup.addListener(() => {
  void clearLegacyLocalState();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (
    !alarm?.name?.startsWith(AI_RETRY_ALARM_PREFIX) &&
    !alarm?.name?.startsWith(PRIORITIZATION_RETRY_ALARM_PREFIX)
  ) {
    return;
  }

  const prefix = alarm.name.startsWith(AI_RETRY_ALARM_PREFIX)
    ? AI_RETRY_ALARM_PREFIX
    : PRIORITIZATION_RETRY_ALARM_PREFIX;
  const tabId = Number.parseInt(alarm.name.slice(prefix.length), 10);

  if (!Number.isInteger(tabId)) {
    return;
  }

  logServiceWorkerEvent(
    prefix === AI_RETRY_ALARM_PREFIX
      ? "ai-validation-alarm-fired"
      : "ai-prioritization-alarm-fired",
    {
      tabId,
      alarm: alarm.name,
    }
  );
  void ensureHydratedState(tabId).then(() =>
    prefix === AI_RETRY_ALARM_PREFIX
      ? ensureAiValidationRun(tabId)
      : ensureAiPrioritizationRun(tabId)
  );
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  void handleMessage(message, _sender)
    .then((response) => sendResponse(response))
    .catch((error) => {
      logServiceWorkerEvent("background-error", { message: error.message });
      sendResponse({ ok: false, error: error.message });
    });

  return true;
});

async function handleMessage(message, sender) {
  const tabId = resolveTabId(message, sender);
  const tablessMessageTypes = new Set([
    MESSAGE_TYPES.getAiConfig,
    MESSAGE_TYPES.setAiConfig,
    MESSAGE_TYPES.getAiPrioritizationConfig,
    MESSAGE_TYPES.setAiPrioritizationConfig,
  ]);

  if (
    tabId == null &&
    !tablessMessageTypes.has(message?.type) &&
    message?.type !== MESSAGE_TYPES.downloadResultRequest &&
    message?.type !== MESSAGE_TYPES.enrichmentStartRequest &&
    message?.type !== MESSAGE_TYPES.exportRawRequest &&
    message?.type !== MESSAGE_TYPES.exportEnrichedRequest
  ) {
    return { ok: false, error: "tabId is required" };
  }

  if (tabId != null) {
    await ensureHydratedState(tabId);
  }

  switch (message?.type) {
    case MESSAGE_TYPES.getState: {
      const state = getSerializableState(tabId);
      return { ok: true, state, tabId };
    }

    case MESSAGE_TYPES.resetDebugRequest: {
      const activeRun = activeEnrichments.get(tabId);
      const activeAiRun = activeAiValidationRuns.get(tabId);

      if (activeRun) {
        activeRun.cancelled = true;
      }

      if (activeAiRun) {
        activeAiRun.cancelled = true;
      }

      const state = await resetDebugState(tabId);
      await chrome.alarms.clear(`${AI_RETRY_ALARM_PREFIX}${tabId}`);
      logServiceWorkerEvent("debug-reset-requested", { tabId });
      await sendCrawlerCommand(tabId, "reset");
      await broadcastCountUpdated(tabId, state);
      return { ok: true, state };
    }

    case MESSAGE_TYPES.feedReady: {
      const state = await markFeedReady(tabId, message.feedFound);
      logServiceWorkerEvent("feed-ready", {
        tabId,
        feedFound: Boolean(message.feedFound),
        runState: state.runState,
      });
      await broadcastCountUpdated(tabId, state);
      return { ok: true, state };
    }

    case MESSAGE_TYPES.setTargetRequest: {
      const state = await setTargetCount(tabId, message.targetCount);
      logServiceWorkerEvent("target-updated", {
        tabId,
        targetCount: state.targetCount,
      });
      await broadcastCountUpdated(tabId, state);
      return { ok: true, state };
    }

    case MESSAGE_TYPES.startRequest: {
      return startCrawlerForTab(tabId, message.targetCount);
    }

    case MESSAGE_TYPES.stopRequest: {
      const preStop = getSerializableState(tabId);

      if (isFullRunRunning(preStop)) {
        return stopFullRun(tabId);
      }

      if (preStop.runState !== RUN_STATES.running && preStop.runState !== RUN_STATES.stopping) {
        return { ok: true, state: preStop };
      }

      const state = await requestStopCrawler(tabId);
      logServiceWorkerEvent("stop-requested", { tabId });
      await broadcastCountUpdated(tabId, state);
      await sendCrawlerCommand(tabId, "stop");
      return { ok: true, state };
    }

    case MESSAGE_TYPES.fullRunStartRequest: {
      if (tabId == null) {
        return { ok: false, error: "tabId is required" };
      }

      return startFullRun(tabId, {
        targetCount: message.targetCount,
        resume: false,
      });
    }

    case MESSAGE_TYPES.fullRunResumeRequest: {
      if (tabId == null) {
        return { ok: false, error: "tabId is required" };
      }

      return startFullRun(tabId, {
        targetCount: message.targetCount,
        resume: true,
      });
    }

    case MESSAGE_TYPES.newItems: {
      if (!Array.isArray(message.items)) {
        return { ok: false, error: "items must be an array" };
      }

      const mergeResult = mergeNewItems(tabId, message.items);
      if (Array.isArray(message.skippedSamples) && message.skippedSamples.length) {
        await appendIgnoredSamples(tabId, message.skippedSamples);
      }
      const state = await persistState(tabId);
      logServiceWorkerEvent("items-merged", {
        tabId,
        receivedCount: message.items.length,
        addedCount: mergeResult.addedCount,
        totalCount: state.count,
      });
      await broadcastCountUpdated(tabId, state);
      return { ok: true, addedCount: mergeResult.addedCount, state };
    }

    case MESSAGE_TYPES.getAiConfig: {
      const config = await getAiConfig();
      return { ok: true, config };
    }

    case MESSAGE_TYPES.setAiConfig: {
      const config = await saveAiConfig(message.config);
      logServiceWorkerEvent("ai-config-updated", {
        enabled: config.enabled,
        model: config.model,
      });
      return { ok: true, config };
    }

    case MESSAGE_TYPES.getAiPrioritizationConfig: {
      const config = await getAiPrioritizationConfig();
      return { ok: true, config };
    }

    case MESSAGE_TYPES.setAiPrioritizationConfig: {
      const config = await saveAiPrioritizationConfig(message.config);
      logServiceWorkerEvent("ai-prioritization-config-updated", {
        model: config.model,
      });
      return { ok: true, config };
    }

    case MESSAGE_TYPES.aiValidationStartRequest: {
      if (tabId == null) {
        return { ok: false, error: "tabId is required" };
      }

      return startAiValidationForTab(tabId);
    }

    case MESSAGE_TYPES.aiValidationCancelRequest: {
      if (tabId == null) {
        return { ok: false, error: "tabId is required" };
      }

      const activeRun = activeAiValidationRuns.get(tabId);
      await chrome.alarms.clear(`${AI_RETRY_ALARM_PREFIX}${tabId}`);

      if (!activeRun) {
        const state = await setAiQueueState(tabId, {
          phase: AI_QUEUE_PHASES.cancelled,
          retryAfterUntil: null,
          lastError: null,
          activeChunkFingerprints: [],
          lastMessage: COPY_TEXT.ai.cancellationRequested,
        });
        await broadcastAiActivity(tabId, COPY_TEXT.ai.cancellationRequested);
        await broadcastCountUpdated(tabId, state);
        return { ok: true, state };
      }

      activeRun.cancelled = true;
      const state = await setAiQueueState(tabId, {
        phase: AI_QUEUE_PHASES.cancelled,
        retryAfterUntil: null,
        lastError: null,
        activeChunkFingerprints: [],
        lastMessage: COPY_TEXT.ai.cancellationRequested,
      });
      await broadcastAiActivity(tabId, COPY_TEXT.ai.cancellationRequested);
      await broadcastCountUpdated(tabId, state);
      return { ok: true, state };
    }

    case MESSAGE_TYPES.aiPrioritizationStartRequest: {
      if (tabId == null) {
        return { ok: false, error: "tabId is required" };
      }

      return startAiPrioritizationForTab(tabId);
    }

    case MESSAGE_TYPES.aiPrioritizationCancelRequest: {
      if (tabId == null) {
        return { ok: false, error: "tabId is required" };
      }

      const activeRun = activeAiPrioritizationRuns.get(tabId);
      await chrome.alarms.clear(`${PRIORITIZATION_RETRY_ALARM_PREFIX}${tabId}`);

      if (!activeRun) {
        const state = await setPrioritizationQueueState(tabId, {
          phase: PRIORITIZATION_QUEUE_PHASES.cancelled,
          retryAfterUntil: null,
          lastError: null,
          lastMessage: COPY_TEXT.prioritization.cancellationRequested,
        });
        await broadcastAiActivity(tabId, COPY_TEXT.prioritization.cancellationRequested);
        await broadcastCountUpdated(tabId, state);
        return { ok: true, state };
      }

      activeRun.cancelled = true;
      const state = await setPrioritizationQueueState(tabId, {
        phase: PRIORITIZATION_QUEUE_PHASES.cancelled,
        retryAfterUntil: null,
        lastError: null,
        lastMessage: COPY_TEXT.prioritization.cancellationRequested,
      });
      await broadcastAiActivity(tabId, COPY_TEXT.prioritization.cancellationRequested);
      await broadcastCountUpdated(tabId, state);
      return { ok: true, state };
    }

    case MESSAGE_TYPES.crawlerProgress: {
      if (message.phase === "stopped") {
        const state = await finalizeStopCrawler(
          tabId,
          message.reason === "stalled" ? "stalled" : "user"
        );
        logServiceWorkerEvent("crawler-stopped", {
          tabId,
          reason: message.reason || "user",
        });
        await broadcastCountUpdated(tabId, state);
        return {
          ok: true,
          state,
          shouldStop: true,
          stopReason: message.reason || "user",
        };
      }

      const progressResult = await applyCrawlerProgress(tabId, {
        addedCount: message.addedCount,
        noProgressLimit: NO_PROGRESS_LIMIT,
        stalledWaitLimit: STALLED_WAIT_LIMIT,
      });

      logServiceWorkerEvent("crawler-progress", {
        tabId,
        addedCount: message.addedCount || 0,
        totalListItems: message.totalListItems || 0,
        noProgressCycles: progressResult.state.noProgressCycles,
        stalledWaitCount: progressResult.state.stalledWaitCount,
        count: progressResult.state.count,
        runState: progressResult.state.runState,
        shouldLongWait: progressResult.shouldLongWait,
        longWaitMs: progressResult.longWaitMs || 0,
        stopReason: progressResult.stopReason,
      });

      await broadcastCountUpdated(tabId, progressResult.state);
      return { ok: true, ...progressResult };
    }

    case MESSAGE_TYPES.log: {
      logServiceWorkerEvent(message.event || "content-log", {
        tabId,
        payload: message.payload || null,
      });
      return { ok: true };
    }

    case MESSAGE_TYPES.exportRawRequest: {
      if (tabId == null) {
        return { ok: false, error: "tabId is required for export" };
      }

      const state = getSerializableState(tabId);

      if (!state.count) {
        return { ok: false, error: "No posts available to export." };
      }

      logServiceWorkerEvent("raw-export-requested", {
        tabId,
        count: state.count,
      });
      const exportResult = await downloadJsonExport({
        items: state.items.map(toRawExportItem),
        filename: buildExportFilename(),
      });

      logServiceWorkerEvent("raw-export-completed", {
        tabId,
        filename: exportResult.filename,
        count: state.count,
      });

      return { type: MESSAGE_TYPES.exportResult, ...exportResult };
    }

    case MESSAGE_TYPES.downloadResultRequest: {
      if (tabId == null) {
        return { ok: false, error: "tabId is required for export" };
      }

      const state = getSerializableState(tabId);

      if (isProcessingLocked(state)) {
        return { ok: false, error: "Wait for the active process to finish before downloading." };
      }

      const latestResult = getLatestResultItems(tabId);

      if (!latestResult.items.length) {
        return { ok: false, error: "No posts available to download." };
      }

      const items =
        latestResult.mode === "enriched"
          ? latestResult.items.map(toEnrichedExportItem)
          : latestResult.items.map(toRawExportItem);
      const exportResult = await downloadJsonExport({
        items,
        filename: buildExportFilename(),
      });
      logServiceWorkerEvent("result-download-completed", {
        tabId,
        mode: latestResult.mode,
        filename: exportResult.filename,
        count: items.length,
      });
      return {
        type: MESSAGE_TYPES.exportResult,
        ...exportResult,
        mode: latestResult.mode,
      };
    }

    case MESSAGE_TYPES.enrichmentStartRequest: {
      if (tabId == null) {
        return { ok: false, error: "tabId is required for enrichment" };
      }

      return startEnrichmentForTab(tabId);
    }

    case MESSAGE_TYPES.exportEnrichedRequest: {
      if (tabId == null) {
        return { ok: false, error: "tabId is required for export" };
      }

      const state = getSerializableState(tabId);

      if (state.runState === RUN_STATES.running || state.runState === RUN_STATES.stopping) {
        return {
          ok: false,
          error: "Stop the crawler before running enriched export.",
        };
      }

      if (!state.count) {
        return { ok: false, error: "No posts available to enrich." };
      }

      if (
        state.enrichment?.status === ENRICHMENT_STATES.completed &&
        state.enrichment?.readyForDownload
      ) {
        const enrichedItems = getLatestResultItems(tabId).items.map(toEnrichedExportItem);
        const exportResult = await downloadJsonExport({
          items: enrichedItems,
          filename: buildExportFilename(),
        });
        logServiceWorkerEvent("enriched-export-completed", {
          tabId,
          filename: exportResult.filename,
          count: enrichedItems.length,
        });
        return { type: MESSAGE_TYPES.exportResult, ...exportResult, ready: true };
      }

      return handleMessage(
        {
          type: MESSAGE_TYPES.enrichmentStartRequest,
          tabId,
        },
        sender
      );
    }

    case MESSAGE_TYPES.exportPreviewRequest: {
      if (tabId == null) {
        return { ok: false, error: "tabId is required for preview" };
      }

      const state = getSerializableState(tabId);
      const mode = message.mode === "enriched" ? "enriched" : "raw";

      if (mode === "enriched") {
        if (
          state.enrichment?.status !== ENRICHMENT_STATES.completed ||
          !state.enrichment?.readyForDownload
        ) {
          return {
            ok: false,
            error: "Enriched preview is available after enrichment completes.",
          };
        }
      }

      const items =
        mode === "enriched"
          ? getLatestResultItems(tabId).items.map(toEnrichedExportItem)
          : state.items.map(toRawExportItem);

      return {
        ok: true,
        mode,
        count: items.length,
        filename: buildExportFilename(),
        json: serializeExportItems(items),
      };
    }

    case MESSAGE_TYPES.debugIgnoredSamplesRequest: {
      if (tabId == null) {
        return { ok: false, error: "tabId is required for ignored samples" };
      }

      const state = getSerializableState(tabId);
      return {
        ok: true,
        count: state.ignoredSamples?.length || 0,
        json: JSON.stringify(state.ignoredSamples || [], null, 2),
      };
    }

    case MESSAGE_TYPES.debugFeedDumpRequest: {
      if (tabId == null) {
        return { ok: false, error: "tabId is required for feed dump" };
      }

      const response = await chrome.tabs.sendMessage(tabId, {
        type: MESSAGE_TYPES.debugFeedDumpRequest,
      });

      if (!response?.ok) {
        return {
          ok: false,
          error: response?.error || "Failed to capture feed dump.",
        };
      }

      return response;
    }

    case MESSAGE_TYPES.enrichmentCancelRequest: {
      if (tabId == null) {
        return { ok: false, error: "tabId is required" };
      }

      const activeRun = activeEnrichments.get(tabId);

      if (!activeRun) {
        return { ok: true, state: getSerializableState(tabId) };
      }

      activeRun.cancelled = true;
      const state = await cancelEnrichment(tabId, "Enrichment cancellation requested.");
      await broadcastCountUpdated(tabId, state);
      return { ok: true, state };
    }

    default:
      return { ok: false, error: "unknown message type" };
  }
}

async function broadcastCountUpdated(tabId, state) {
  const payload = {
    type: MESSAGE_TYPES.countUpdated,
    tabId,
    count: state.count,
    repostCount: state.repostCount,
    status: state.status,
    runState: state.runState,
    targetCount: state.targetCount,
    noProgressCycles: state.noProgressCycles,
    stalledWaitCount: state.stalledWaitCount,
    enrichment: state.enrichment,
    aiCounts: state.aiCounts,
    aiQueue: state.aiQueue,
    fullRun: state.fullRun,
  };

  try {
    await chrome.runtime.sendMessage(payload);
  } catch {
    // Popup listeners are optional and often disconnected.
  }

  try {
    await chrome.runtime.sendMessage({
      type: MESSAGE_TYPES.aiStatusUpdated,
      tabId,
      aiCounts: state.aiCounts,
      aiQueue: state.aiQueue,
    });
  } catch {
    // Popup listeners are optional and often disconnected.
  }

  try {
    await chrome.tabs.sendMessage(tabId, payload);
  } catch {
    // Content scripts are optional for non-LinkedIn tabs.
  }
}

async function broadcastAiActivity(tabId, text) {
  if (!text) {
    return;
  }

  try {
    await chrome.tabs.sendMessage(tabId, {
      type: MESSAGE_TYPES.aiActivity,
      text,
    });
  } catch {
    // Content scripts are optional for non-LinkedIn tabs.
  }
}

function isEnrichmentRunning(state) {
  return state?.enrichment?.status === ENRICHMENT_STATES.running;
}

function isAiValidationRunning(state) {
  return [AI_QUEUE_PHASES.running, AI_QUEUE_PHASES.backingOff].includes(state?.aiQueue?.phase);
}

function isPrioritizationRunning(state) {
  return [PRIORITIZATION_QUEUE_PHASES.running, PRIORITIZATION_QUEUE_PHASES.backingOff].includes(
    state?.prioritizationQueue?.phase
  );
}

function isProcessingLocked(state) {
  return (
    state?.runState === RUN_STATES.running ||
    state?.runState === RUN_STATES.stopping ||
    isEnrichmentRunning(state) ||
    isAiValidationRunning(state) ||
    isPrioritizationRunning(state) ||
    isFullRunActive(state)
  );
}

function isFullRunRunning(state) {
  return state?.fullRun?.status === FULL_RUN_STATES.running;
}

function isFullRunActive(state) {
  return [FULL_RUN_STATES.running, FULL_RUN_STATES.stopped].includes(state?.fullRun?.status);
}

async function startCrawlerForTab(tabId, targetCount) {
  const preStart = getSerializableState(tabId);

  if (preStart.runState === RUN_STATES.unavailable) {
    return { ok: false, error: "LinkedIn feed is unavailable on this tab." };
  }

  if (preStart.runState === RUN_STATES.running || preStart.runState === RUN_STATES.stopping) {
    return { ok: true, state: preStart };
  }

  const state = await startCrawler(tabId, targetCount);
  logServiceWorkerEvent("start-requested", {
    tabId,
    targetCount: state.targetCount,
  });
  await broadcastCountUpdated(tabId, state);
  const commandDelivered = await sendCrawlerCommand(tabId, "start", {
    targetCount: state.targetCount,
  });

  if (!commandDelivered) {
    const unavailableState = await markFeedReady(tabId, false);
    await broadcastCountUpdated(tabId, unavailableState);
    return {
      ok: false,
      error: "LinkedIn feed is unavailable on this tab.",
      state: unavailableState,
    };
  }

  return { ok: true, state };
}

async function startEnrichmentForTab(tabId) {
  const state = getSerializableState(tabId);

  if (state.runState === RUN_STATES.running || state.runState === RUN_STATES.stopping) {
    return { ok: false, error: "Stop the crawler before running enrichment." };
  }

  if (isAiValidationRunning(state)) {
    return { ok: false, error: "Wait for AI validation to finish before running enrichment." };
  }

  if (isPrioritizationRunning(state)) {
    return {
      ok: false,
      error: "Wait for AI prioritization to finish before running enrichment.",
    };
  }

  if (!state.count) {
    return { ok: false, error: "No posts available to enrich." };
  }

  if (activeEnrichments.has(tabId)) {
    return {
      ok: true,
      started: false,
      enrichment: state.enrichment,
    };
  }

  const startedState = await startEnrichment(tabId, {
    totalPosts: state.items.length,
    totalAuthors: countDistinctAuthors(state.items),
    lastMessage: COPY_TEXT.enrichment.starting,
  });
  await broadcastCountUpdated(tabId, startedState);
  void runEnrichment(tabId);
  return {
    ok: true,
    started: true,
    enrichment: startedState.enrichment,
  };
}

async function startAiValidationForTab(tabId) {
  const state = getSerializableState(tabId);
  const config = await getAiConfig();
  const configError = getAiConfigError(config);

  if (state.runState === RUN_STATES.running || state.runState === RUN_STATES.stopping) {
    return { ok: false, error: "Stop the crawler before running AI validation." };
  }

  if (isEnrichmentRunning(state)) {
    return { ok: false, error: "Wait for enrichment to finish before running AI validation." };
  }

  if (isPrioritizationRunning(state)) {
    return {
      ok: false,
      error: "Wait for AI prioritization to finish before running AI validation.",
    };
  }

  if (activeAiValidationRuns.has(tabId)) {
    return { ok: true, started: false, aiQueue: state.aiQueue };
  }

  if (!state.count) {
    return { ok: false, error: "No posts available for AI validation." };
  }

  if (configError) {
    const queueState = await setAiQueueState(tabId, {
      phase: AI_QUEUE_PHASES.configError,
      retryAfterUntil: null,
      lastError: configError,
      lastMessage: COPY_TEXT.ai.configNeedsAttention,
    });
    await broadcastCountUpdated(tabId, queueState);
    return { ok: false, error: configError, aiQueue: queueState.aiQueue };
  }

  await chrome.alarms.clear(`${AI_RETRY_ALARM_PREFIX}${tabId}`);
  await resetAiValidationStatuses(tabId);
  const eligibleItems = getAiValidationEligibleItems(tabId);

  if (!eligibleItems.length) {
    return { ok: false, error: "No posts available for AI validation." };
  }

  const totalChunks = Math.ceil(eligibleItems.length / AI_RATE_LIMIT.chunkSize);
  const startedState = await setAiQueueState(tabId, {
    phase: AI_QUEUE_PHASES.running,
    retryAfterUntil: null,
    lastError: null,
    lastRequestAt: null,
    totalPosts: eligibleItems.length,
    processedPosts: 0,
    totalChunks,
    completedChunks: 0,
    currentChunkIndex: 1,
    activeChunkFingerprints: [],
    lastMessage: COPY_TEXT.ai.startingBulkRun,
  });
  await broadcastAiActivity(
    tabId,
    COPY_TEXT.ai.validationStarted(eligibleItems.length, totalChunks)
  );
  await broadcastCountUpdated(tabId, startedState);
  void ensureAiValidationRun(tabId);
  return { ok: true, started: true, aiQueue: startedState.aiQueue };
}

async function startAiPrioritizationForTab(tabId, { allowFullRun = false } = {}) {
  const state = getSerializableState(tabId);
  const validationConfig = await getAiConfig();
  const prioritizationConfig = await getAiPrioritizationConfig();
  const configError = getAiPrioritizationConfigError(validationConfig, prioritizationConfig);

  if (state.runState === RUN_STATES.running || state.runState === RUN_STATES.stopping) {
    return { ok: false, error: "Stop the crawler before running AI prioritization." };
  }

  if (isEnrichmentRunning(state)) {
    return { ok: false, error: "Wait for enrichment to finish before running AI prioritization." };
  }

  if (isAiValidationRunning(state)) {
    return { ok: false, error: COPY_TEXT.prioritization.validationIncomplete };
  }

  if (isPrioritizationRunning(state)) {
    return { ok: true, started: false, prioritizationQueue: state.prioritizationQueue };
  }

  if (!allowFullRun && isFullRunActive(state)) {
    return { ok: false, error: "Wait for Run Full to finish before running AI prioritization." };
  }

  if (!state.count) {
    return { ok: false, error: "No posts available for AI prioritization." };
  }

  if ((state.aiCounts?.pending || 0) > 0 || state.aiQueue?.phase !== AI_QUEUE_PHASES.completed) {
    return { ok: false, error: COPY_TEXT.prioritization.validationIncomplete };
  }

  await chrome.alarms.clear(`${PRIORITIZATION_RETRY_ALARM_PREFIX}${tabId}`);
  await clearRankings(tabId);

  if (configError) {
    const queueState = await setPrioritizationQueueState(tabId, {
      phase: PRIORITIZATION_QUEUE_PHASES.configError,
      retryAfterUntil: null,
      lastError: configError,
      lastMessage: COPY_TEXT.prioritization.configNeedsAttention,
    });
    await broadcastCountUpdated(tabId, queueState);
    return { ok: false, error: configError, prioritizationQueue: queueState.prioritizationQueue };
  }
  const eligibleItems = getAiPrioritizationEligibleItems(tabId);

  if (!eligibleItems.length) {
    const completedState = await setPrioritizationQueueState(tabId, {
      phase: PRIORITIZATION_QUEUE_PHASES.completed,
      retryAfterUntil: null,
      lastError: null,
      lastRequestAt: new Date().toISOString(),
      totalPosts: 0,
      processedPosts: 0,
      selectedCount: 0,
      attempts: 0,
      lastMessage: COPY_TEXT.prioritization.noCandidates,
    });
    await broadcastAiActivity(tabId, COPY_TEXT.prioritization.noCandidates);
    await broadcastCountUpdated(tabId, completedState);
    return { ok: true, started: true, prioritizationQueue: completedState.prioritizationQueue };
  }

  const startedState = await setPrioritizationQueueState(tabId, {
    phase: PRIORITIZATION_QUEUE_PHASES.running,
    retryAfterUntil: null,
    lastError: null,
    lastRequestAt: new Date().toISOString(),
    totalPosts: eligibleItems.length,
    processedPosts: 0,
    selectedCount: 0,
    attempts: 0,
    lastMessage: COPY_TEXT.prioritization.startingBulkRun,
  });
  await broadcastAiActivity(
    tabId,
    COPY_TEXT.prioritization.prioritizationStarted(eligibleItems.length)
  );
  await broadcastCountUpdated(tabId, startedState);
  void ensureAiPrioritizationRun(tabId);
  return { ok: true, started: true, prioritizationQueue: startedState.prioritizationQueue };
}

async function startFullRun(tabId, { targetCount, resume = false } = {}) {
  const state = getSerializableState(tabId);

  if (activeFullRuns.has(tabId)) {
    return { ok: true, started: false, fullRun: state.fullRun };
  }

  if (resume) {
    if (state.fullRun?.status !== FULL_RUN_STATES.stopped) {
      return { ok: false, error: "No stopped Run Full session is available to resume." };
    }
  } else if (isFullRunActive(state)) {
    return { ok: false, error: "Run Full is already active. Use Resume to continue it." };
  }

  if (hasManualProcessRunning(state)) {
    return { ok: false, error: "Wait for the active process to finish before running Full." };
  }

  const startedAt = resume
    ? state.fullRun.startedAt || new Date().toISOString()
    : new Date().toISOString();
  const startStage =
    resume && state.fullRun?.stage && state.fullRun.stage !== FULL_RUN_STAGES.idle
      ? state.fullRun.stage
      : FULL_RUN_STAGES.crawl;
  const runningState = await setFullRunState(tabId, {
    status: FULL_RUN_STATES.running,
    stage: startStage,
    startedAt,
    lastMessage: resume
      ? COPY_TEXT.fullRun.resumedFrom(formatFullRunStage(startStage))
      : COPY_TEXT.fullRun.started,
  });
  await broadcastCountUpdated(tabId, runningState);

  const run = {
    cancelled: false,
    promise: null,
  };
  run.promise = runFullSequence(tabId, run, {
    startStage,
    targetCount: targetCount || state.targetCount,
  }).finally(() => {
    activeFullRuns.delete(tabId);
  });
  activeFullRuns.set(tabId, run);

  logServiceWorkerEvent(resume ? "full-run-resumed" : "full-run-started", {
    tabId,
    stage: startStage,
    targetCount: targetCount || state.targetCount,
  });
  return { ok: true, started: true, fullRun: runningState.fullRun };
}

function hasManualProcessRunning(state) {
  return (
    state?.runState === RUN_STATES.running ||
    state?.runState === RUN_STATES.stopping ||
    isEnrichmentRunning(state) ||
    isAiValidationRunning(state) ||
    isPrioritizationRunning(state)
  );
}

async function runFullSequence(tabId, run, { startStage, targetCount } = {}) {
  try {
    if (startStage === FULL_RUN_STAGES.crawl) {
      const shouldContinue = await runFullCrawlerStage(tabId, run, targetCount);
      if (!shouldContinue) {
        return;
      }
    }

    if ([FULL_RUN_STAGES.crawl, FULL_RUN_STAGES.enrichment].includes(startStage)) {
      const shouldContinue = await runFullEnrichmentStage(tabId, run);
      if (!shouldContinue) {
        return;
      }
    }

    const shouldComplete = await runFullAiValidationStage(tabId, run);
    if (!shouldComplete) {
      return;
    }

    const shouldPrioritize = await runFullPrioritizationStage(tabId, run);
    if (!shouldPrioritize) {
      return;
    }

    const completedState = await setFullRunState(tabId, {
      status: FULL_RUN_STATES.completed,
      stage: FULL_RUN_STAGES.prioritization,
      lastMessage: COPY_TEXT.fullRun.completedAfterPrioritization,
    });
    await broadcastAiActivity(tabId, COPY_TEXT.fullRun.completedAfterPrioritization);
    await broadcastCountUpdated(tabId, completedState);
    logServiceWorkerEvent("full-run-completed", { tabId });
  } catch (error) {
    await failFullRun(tabId, error.message || "Run Full failed.");
  }
}

async function runFullCrawlerStage(tabId, run, targetCount) {
  const stageState = await setFullRunState(tabId, {
    status: FULL_RUN_STATES.running,
    stage: FULL_RUN_STAGES.crawl,
    lastMessage: COPY_TEXT.fullRun.runningStart,
  });
  await broadcastCountUpdated(tabId, stageState);

  const startResponse = await startCrawlerForTab(tabId, targetCount);
  if (!startResponse?.ok) {
    await failFullRun(tabId, startResponse?.error || COPY_TEXT.fullRun.failedToStartCrawler);
    return false;
  }

  const crawlerState = await waitForFullRunCondition(tabId, run, (state) => {
    if (state.fullRun?.status === FULL_RUN_STATES.stopped) {
      return { done: true, state, stopped: true };
    }

    if (state.runState !== RUN_STATES.running && state.runState !== RUN_STATES.stopping) {
      return { done: true, state };
    }

    return { done: false };
  });

  if (!crawlerState || run.cancelled || crawlerState.fullRun?.status === FULL_RUN_STATES.stopped) {
    return false;
  }

  if (!crawlerState.count) {
    await failFullRun(tabId, COPY_TEXT.fullRun.stoppedBecauseZeroPosts);
    return false;
  }

  if (crawlerState.runState === RUN_STATES.unavailable) {
    await failFullRun(tabId, COPY_TEXT.fullRun.stoppedBecauseFeedUnavailable);
    return false;
  }

  const completedState = await setFullRunState(tabId, {
    status: FULL_RUN_STATES.running,
    stage: FULL_RUN_STAGES.enrichment,
    lastMessage: COPY_TEXT.fullRun.startedWithPosts(crawlerState.count),
  });
  await broadcastCountUpdated(tabId, completedState);
  return true;
}

async function runFullEnrichmentStage(tabId, run) {
  const stageState = await setFullRunState(tabId, {
    status: FULL_RUN_STATES.running,
    stage: FULL_RUN_STAGES.enrichment,
    lastMessage: COPY_TEXT.fullRun.runningEnrichment,
  });
  await broadcastCountUpdated(tabId, stageState);

  const enrichmentResponse = await startEnrichmentForTab(tabId);
  if (!enrichmentResponse?.ok) {
    await failFullRun(
      tabId,
      enrichmentResponse?.error || COPY_TEXT.fullRun.failedToStartEnrichment
    );
    return false;
  }

  const enrichmentState = await waitForFullRunCondition(tabId, run, (state) => {
    if (state.fullRun?.status === FULL_RUN_STATES.stopped) {
      return { done: true, state, stopped: true };
    }

    if (!isEnrichmentRunning(state)) {
      return { done: true, state };
    }

    return { done: false };
  });

  if (
    !enrichmentState ||
    run.cancelled ||
    enrichmentState.fullRun?.status === FULL_RUN_STATES.stopped
  ) {
    return false;
  }

  if (enrichmentState.enrichment?.status !== ENRICHMENT_STATES.completed) {
    await failFullRun(
      tabId,
      enrichmentState.enrichment?.lastMessage || COPY_TEXT.fullRun.stoppedBecauseEnrichmentFailed
    );
    return false;
  }

  const completedState = await setFullRunState(tabId, {
    status: FULL_RUN_STATES.running,
    stage: FULL_RUN_STAGES.ai,
    lastMessage: COPY_TEXT.enrichment.completionForRunFull,
  });
  await broadcastCountUpdated(tabId, completedState);
  return true;
}

async function runFullAiValidationStage(tabId, run) {
  const stageState = await setFullRunState(tabId, {
    status: FULL_RUN_STATES.running,
    stage: FULL_RUN_STAGES.ai,
    lastMessage: COPY_TEXT.fullRun.runningAiValidation,
  });
  await broadcastCountUpdated(tabId, stageState);

  const aiResponse = await startAiValidationForTab(tabId);
  if (!aiResponse?.ok) {
    await failFullRun(tabId, aiResponse?.error || COPY_TEXT.fullRun.failedToStartAiValidation);
    return false;
  }

  const aiState = await waitForFullRunCondition(tabId, run, (state) => {
    if (state.fullRun?.status === FULL_RUN_STATES.stopped) {
      return { done: true, state, stopped: true };
    }

    if (!isAiValidationRunning(state)) {
      return { done: true, state };
    }

    return { done: false };
  });

  if (!aiState || run.cancelled || aiState.fullRun?.status === FULL_RUN_STATES.stopped) {
    return false;
  }

  if (aiState.aiQueue?.phase !== AI_QUEUE_PHASES.completed) {
    await failFullRun(
      tabId,
      aiState.aiQueue?.lastError ||
        aiState.aiQueue?.lastMessage ||
        COPY_TEXT.fullRun.stoppedBecauseAiValidationFailed
    );
    return false;
  }

  const completedState = await setFullRunState(tabId, {
    status: FULL_RUN_STATES.running,
    stage: FULL_RUN_STAGES.prioritization,
    lastMessage: COPY_TEXT.prioritization.completionForRunFull,
  });
  await broadcastCountUpdated(tabId, completedState);
  return true;
}

async function runFullPrioritizationStage(tabId, run) {
  const stageState = await setFullRunState(tabId, {
    status: FULL_RUN_STATES.running,
    stage: FULL_RUN_STAGES.prioritization,
    lastMessage: COPY_TEXT.fullRun.runningPrioritization,
  });
  await broadcastCountUpdated(tabId, stageState);

  const prioritizationResponse = await startAiPrioritizationForTab(tabId, {
    allowFullRun: true,
  });
  if (!prioritizationResponse?.ok) {
    await failFullRun(
      tabId,
      prioritizationResponse?.error || COPY_TEXT.fullRun.failedToStartAiPrioritization
    );
    return false;
  }

  const prioritizationState = await waitForFullRunCondition(tabId, run, (state) => {
    if (state.fullRun?.status === FULL_RUN_STATES.stopped) {
      return { done: true, state, stopped: true };
    }

    if (!isPrioritizationRunning(state)) {
      return { done: true, state };
    }

    return { done: false };
  });

  if (
    !prioritizationState ||
    run.cancelled ||
    prioritizationState.fullRun?.status === FULL_RUN_STATES.stopped
  ) {
    return false;
  }

  if (prioritizationState.prioritizationQueue?.phase !== PRIORITIZATION_QUEUE_PHASES.completed) {
    await failFullRun(
      tabId,
      prioritizationState.prioritizationQueue?.lastError ||
        prioritizationState.prioritizationQueue?.lastMessage ||
        COPY_TEXT.fullRun.stoppedBecauseAiPrioritizationFailed
    );
    return false;
  }

  return true;
}

async function waitForFullRunCondition(tabId, run, predicate) {
  while (!run.cancelled) {
    const state = getSerializableState(tabId);
    const result = predicate(state);

    if (result?.done) {
      return result.state || state;
    }

    await delay(FULL_RUN_POLL_MS);
  }

  return null;
}

async function stopFullRun(tabId) {
  const activeRun = activeFullRuns.get(tabId);
  if (activeRun) {
    activeRun.cancelled = true;
  }

  let state = getSerializableState(tabId);
  const stage = state.fullRun?.stage || getFullRunStageForState(state);

  if (state.runState === RUN_STATES.running || state.runState === RUN_STATES.stopping) {
    state = await requestStopCrawler(tabId);
    await sendCrawlerCommand(tabId, "stop");
  }

  if (isEnrichmentRunning(state)) {
    const activeEnrichment = activeEnrichments.get(tabId);
    if (activeEnrichment) {
      activeEnrichment.cancelled = true;
    }
    state = await cancelEnrichment(tabId, COPY_TEXT.fullRun.stopRequestedDuringEnrichment);
  }

  if (isAiValidationRunning(state)) {
    const activeAiRun = activeAiValidationRuns.get(tabId);
    if (activeAiRun) {
      activeAiRun.cancelled = true;
    }
    await chrome.alarms.clear(`${AI_RETRY_ALARM_PREFIX}${tabId}`);
    state = await setAiQueueState(tabId, {
      phase: AI_QUEUE_PHASES.cancelled,
      retryAfterUntil: null,
      lastError: null,
      activeChunkFingerprints: [],
      lastMessage: COPY_TEXT.fullRun.stopRequestedDuringAiValidation,
    });
  }

  if (isPrioritizationRunning(state)) {
    const activePrioritizationRun = activeAiPrioritizationRuns.get(tabId);
    if (activePrioritizationRun) {
      activePrioritizationRun.cancelled = true;
    }
    await chrome.alarms.clear(`${PRIORITIZATION_RETRY_ALARM_PREFIX}${tabId}`);
    state = await setPrioritizationQueueState(tabId, {
      phase: PRIORITIZATION_QUEUE_PHASES.cancelled,
      retryAfterUntil: null,
      lastError: null,
      lastMessage: COPY_TEXT.fullRun.stopRequestedDuringPrioritization,
    });
  }

  const stoppedState = await setFullRunState(tabId, {
    status: FULL_RUN_STATES.stopped,
    stage,
    lastMessage: COPY_TEXT.fullRun.stoppedDuring(formatFullRunStage(stage)),
  });
  await broadcastAiActivity(tabId, stoppedState.fullRun.lastMessage);
  await broadcastCountUpdated(tabId, stoppedState);
  logServiceWorkerEvent("full-run-stopped", { tabId, stage });
  return { ok: true, state: stoppedState };
}

async function failFullRun(tabId, message) {
  const failedState = await setFullRunState(tabId, {
    status: FULL_RUN_STATES.failed,
    lastMessage: message || COPY_TEXT.fullRun.failed,
  });
  await broadcastAiActivity(tabId, failedState.fullRun.lastMessage);
  await broadcastCountUpdated(tabId, failedState);
  logServiceWorkerEvent("full-run-failed", {
    tabId,
    message: failedState.fullRun.lastMessage,
    stage: failedState.fullRun.stage,
  });
}

function getFullRunStageForState(state) {
  if (state?.runState === RUN_STATES.running || state?.runState === RUN_STATES.stopping) {
    return FULL_RUN_STAGES.crawl;
  }

  if (isEnrichmentRunning(state)) {
    return FULL_RUN_STAGES.enrichment;
  }

  if (isAiValidationRunning(state)) {
    return FULL_RUN_STAGES.ai;
  }

  if (isPrioritizationRunning(state)) {
    return FULL_RUN_STAGES.prioritization;
  }

  return state?.fullRun?.stage || FULL_RUN_STAGES.crawl;
}

function formatFullRunStage(stage) {
  switch (stage) {
    case FULL_RUN_STAGES.crawl:
      return "Start";
    case FULL_RUN_STAGES.enrichment:
      return "Enrichment";
    case FULL_RUN_STAGES.ai:
      return "AI";
    case FULL_RUN_STAGES.prioritization:
      return "Prioritization";
    default:
      return "Run Full";
  }
}

function buildExportFilename(date = new Date()) {
  return buildResultFilename(date);
}

function resolveTabId(message, sender) {
  if (Number.isInteger(message?.tabId)) {
    return message.tabId;
  }

  if (Number.isInteger(sender?.tab?.id)) {
    return sender.tab.id;
  }

  return null;
}

async function clearLegacyLocalState() {
  await chrome.storage.local.remove([STORAGE_KEYS.items, STORAGE_KEYS.count, STORAGE_KEYS.status]);
}

async function sendCrawlerCommand(tabId, action, payload = {}) {
  try {
    await chrome.tabs.sendMessage(tabId, {
      type: MESSAGE_TYPES.crawlerCommand,
      action,
      ...payload,
    });
    logServiceWorkerEvent("crawler-command", { tabId, action, payload });
    return true;
  } catch (error) {
    logServiceWorkerEvent("crawler-command-failed", {
      tabId,
      action,
      error: error.message,
    });
    return false;
  }
}

function logServiceWorkerEvent(event, payload = {}) {
  console.log("[harvester][service-worker]", event, payload);
}

function ensureAiValidationRun(tabId) {
  if (activeAiValidationRuns.has(tabId)) {
    return activeAiValidationRuns.get(tabId).promise;
  }

  const run = {
    cancelled: false,
    promise: null,
  };
  run.promise = runAiValidation(tabId, run).finally(() => {
    activeAiValidationRuns.delete(tabId);
  });
  activeAiValidationRuns.set(tabId, run);
  return run.promise;
}

function ensureAiPrioritizationRun(tabId) {
  if (activeAiPrioritizationRuns.has(tabId)) {
    return activeAiPrioritizationRuns.get(tabId).promise;
  }

  const run = {
    cancelled: false,
    promise: null,
  };
  run.promise = runAiPrioritization(tabId, run).finally(() => {
    activeAiPrioritizationRuns.delete(tabId);
  });
  activeAiPrioritizationRuns.set(tabId, run);
  return run.promise;
}

async function runAiValidation(tabId, run) {
  const initialState = getSerializableState(tabId);

  if (initialState.aiQueue?.phase === AI_QUEUE_PHASES.cancelled) {
    return;
  }

  while (true) {
    if (run.cancelled) {
      const cancelledState = await setAiQueueState(tabId, {
        phase: AI_QUEUE_PHASES.cancelled,
        retryAfterUntil: null,
        lastError: null,
        activeChunkFingerprints: [],
        lastMessage: COPY_TEXT.ai.cancellationRequested,
      });
      await broadcastAiActivity(tabId, COPY_TEXT.ai.cancellationRequested);
      await broadcastCountUpdated(tabId, cancelledState);
      return;
    }

    const queuedState = getSerializableState(tabId);
    const activeChunkFingerprints = queuedState.aiQueue?.activeChunkFingerprints || [];
    let eligibleItems = getAiValidationEligibleItems(tabId);
    let chunk =
      activeChunkFingerprints.length > 0
        ? getAiValidationItemsByFingerprint(tabId, activeChunkFingerprints)
        : [];

    if (activeChunkFingerprints.length > 0 && !chunk.length) {
      const clearedState = await setAiQueueState(tabId, {
        activeChunkFingerprints: [],
      });
      await broadcastCountUpdated(tabId, clearedState);
      eligibleItems = getAiValidationEligibleItems(tabId);
    }

    if (!eligibleItems.length) {
      const completedState = await setAiQueueState(tabId, {
        phase: AI_QUEUE_PHASES.completed,
        retryAfterUntil: null,
        lastError: null,
        currentChunkIndex: 0,
        activeChunkFingerprints: [],
        lastMessage: COPY_TEXT.ai.validationCompleted,
      });
      await broadcastAiActivity(tabId, COPY_TEXT.activity.aiCompleted(completedState.aiCounts));
      await broadcastCountUpdated(tabId, completedState);
      return;
    }

    const config = await getAiConfig();
    const configError = getAiConfigError(config);

    if (configError) {
      const queueState = await setAiQueueState(tabId, {
        phase: AI_QUEUE_PHASES.configError,
        retryAfterUntil: null,
        lastError: configError,
        lastMessage: COPY_TEXT.ai.configNeedsAttention,
      });
      await broadcastCountUpdated(tabId, queueState);
      return;
    }

    await pauseForRateLimit(tabId);

    if (run.cancelled) {
      continue;
    }

    if (!chunk.length) {
      chunk = eligibleItems.slice(0, AI_RATE_LIMIT.chunkSize);
    }

    const stateBeforeChunk = getSerializableState(tabId);
    const currentChunkIndex = Math.min(
      (stateBeforeChunk.aiQueue?.completedChunks || 0) + 1,
      Math.max(
        1,
        stateBeforeChunk.aiQueue?.totalChunks ||
          Math.ceil(eligibleItems.length / AI_RATE_LIMIT.chunkSize)
      )
    );
    const processingState = await setAiQueueState(tabId, {
      phase: AI_QUEUE_PHASES.running,
      retryAfterUntil: null,
      lastError: null,
      lastRequestAt: new Date().toISOString(),
      currentChunkIndex,
      activeChunkFingerprints: chunk.map((item) => item.fingerprint),
      lastMessage: COPY_TEXT.ai.chunkRunning(
        currentChunkIndex,
        stateBeforeChunk.aiQueue?.totalChunks || 1
      ),
    });
    await broadcastCountUpdated(tabId, processingState);
    await broadcastAiActivity(
      tabId,
      COPY_TEXT.activity.aiChunkRunning(currentChunkIndex, processingState.aiQueue.totalChunks)
    );

    const attempts =
      Math.max(...chunk.map((item) => Number(item.interest_validation?.attempts || 0)), 0) + 1;
    logServiceWorkerEvent("ai-validation-chunk-started", {
      tabId,
      chunkIndex: currentChunkIndex,
      attempts,
      chunkSize: chunk.length,
      remainingEligible: eligibleItems.length,
    });

    try {
      const result = await validatePostsInterestBulk(chunk, config);
      const interestedIds = new Set(result.interestedIds);
      const updatedState = await updateInterestValidationBatch(
        tabId,
        chunk.map((item) => ({
          fingerprint: item.fingerprint,
          validationPatch: buildValidationResult(
            interestedIds.has(item.fingerprint) ? AI_STATUS.interested : AI_STATUS.notInterested,
            attempts,
            null
          ),
        }))
      );
      const progressedState = await setAiQueueState(tabId, {
        phase: AI_QUEUE_PHASES.running,
        retryAfterUntil: null,
        lastError: null,
        lastRequestAt: new Date().toISOString(),
        processedPosts: updatedState.aiCounts.interested + updatedState.aiCounts.not_interested,
        completedChunks: Math.min(
          updatedState.aiQueue.totalChunks,
          (updatedState.aiQueue.completedChunks || 0) + 1
        ),
        currentChunkIndex: Math.min(
          updatedState.aiQueue.totalChunks,
          (updatedState.aiQueue.completedChunks || 0) + 2
        ),
        activeChunkFingerprints: [],
        lastMessage: COPY_TEXT.ai.chunkCompleted(
          currentChunkIndex,
          updatedState.aiQueue.totalChunks
        ),
      });
      const interestedCount = chunk.filter((item) => interestedIds.has(item.fingerprint)).length;
      logServiceWorkerEvent("ai-validation-chunk-completed", {
        tabId,
        chunkIndex: currentChunkIndex,
        attempts,
        chunkSize: chunk.length,
        interestedCount,
      });
      await broadcastAiActivity(tabId, COPY_TEXT.activity.chunkResult(interestedCount));
      await broadcastCountUpdated(tabId, progressedState);
    } catch (error) {
      const normalizedError = normalizeAiError(error);
      const shouldRetry = shouldRetryGeminiError(normalizedError, attempts);

      if (!shouldRetry) {
        const retryableError = isRetryableAiError(normalizedError);
        const retryAfterUntil = buildRetryAfterUntil(normalizedError.retryAfterMs);
        const updatedState = await updateInterestValidationBatch(
          tabId,
          chunk.map((item) => ({
            fingerprint: item.fingerprint,
            validationPatch: buildValidationResult(
              retryableError ? AI_STATUS.unresolved : AI_STATUS.unknown,
              attempts,
              normalizedError.kind,
              {
                retryAfterMs: normalizedError.retryAfterMs,
                retryAfterUntil,
              }
            ),
          }))
        );
        const failedState = await setAiQueueState(tabId, {
          phase: AI_QUEUE_PHASES.failed,
          retryAfterUntil: null,
          lastError: normalizedError.message,
          completedChunks: Math.min(
            updatedState.aiQueue.totalChunks,
            (updatedState.aiQueue.completedChunks || 0) + 1
          ),
          currentChunkIndex: Math.min(
            updatedState.aiQueue.totalChunks,
            (updatedState.aiQueue.completedChunks || 0) + 2
          ),
          activeChunkFingerprints: [],
          lastMessage: retryableError
            ? COPY_TEXT.ai.chunkFailedUnresolved
            : COPY_TEXT.ai.chunkFailedUnknown,
        });
        logServiceWorkerEvent("ai-validation-chunk-failed", {
          tabId,
          chunkIndex: currentChunkIndex,
          kind: normalizedError.kind,
          attempts,
          message: normalizedError.message,
        });
        const failedMessage = retryableError
          ? COPY_TEXT.ai.chunkFailedUnresolved
          : COPY_TEXT.activity.aiMarkedUnknown;
        await broadcastAiActivity(tabId, failedMessage);
        await broadcastCountUpdated(tabId, failedState);
        return;
      }

      const retryDelayMs = getRetryDelayMs(normalizedError, attempts);
      const retryUntil = new Date(Date.now() + retryDelayMs).toISOString();
      await updateInterestValidationBatch(
        tabId,
        chunk.map((item) => ({
          fingerprint: item.fingerprint,
          validationPatch: {
            attempts,
            error: normalizedError.kind,
          },
        }))
      );
      const queueState = await setAiQueueState(tabId, {
        phase: AI_QUEUE_PHASES.backingOff,
        retryAfterUntil: retryUntil,
        lastError: normalizedError.message,
        currentChunkIndex,
        activeChunkFingerprints: chunk.map((item) => item.fingerprint),
        lastMessage: COPY_TEXT.ai.chunkBackingOff(currentChunkIndex),
      });
      logServiceWorkerEvent("ai-validation-chunk-backoff", {
        tabId,
        chunkIndex: currentChunkIndex,
        kind: normalizedError.kind,
        attempts,
        retryDelayMs,
        retryUntil,
        message: normalizedError.message,
      });
      await broadcastAiActivity(tabId, COPY_TEXT.ai.chunkWaitRetry(Math.ceil(retryDelayMs / 1000)));
      await broadcastCountUpdated(tabId, queueState);
      await scheduleValidationRetryAlarm(tabId, retryDelayMs);
      return;
    }
  }
}

async function runAiPrioritization(tabId, run) {
  while (true) {
    if (run.cancelled) {
      const cancelledState = await setPrioritizationQueueState(tabId, {
        phase: PRIORITIZATION_QUEUE_PHASES.cancelled,
        retryAfterUntil: null,
        lastError: null,
        lastMessage: COPY_TEXT.prioritization.cancellationRequested,
      });
      await broadcastAiActivity(tabId, COPY_TEXT.prioritization.cancellationRequested);
      await broadcastCountUpdated(tabId, cancelledState);
      return;
    }

    const queuedState = getSerializableState(tabId);
    const queue = queuedState.prioritizationQueue || {};

    if (queue.phase === PRIORITIZATION_QUEUE_PHASES.cancelled) {
      return;
    }

    if (
      (queuedState.aiCounts?.pending || 0) > 0 ||
      queuedState.aiQueue?.phase !== AI_QUEUE_PHASES.completed
    ) {
      const failedState = await setPrioritizationQueueState(tabId, {
        phase: PRIORITIZATION_QUEUE_PHASES.failed,
        retryAfterUntil: null,
        lastError: COPY_TEXT.prioritization.validationIncomplete,
        lastMessage: COPY_TEXT.prioritization.failed,
      });
      await broadcastAiActivity(tabId, COPY_TEXT.prioritization.failed);
      await broadcastCountUpdated(tabId, failedState);
      return;
    }

    const config = await getAiConfig();
    const prioritizationConfig = await getAiPrioritizationConfig();
    const configError = getAiPrioritizationConfigError(config, prioritizationConfig);

    if (configError) {
      const queueState = await setPrioritizationQueueState(tabId, {
        phase: PRIORITIZATION_QUEUE_PHASES.configError,
        retryAfterUntil: null,
        lastError: configError,
        lastMessage: COPY_TEXT.prioritization.configNeedsAttention,
      });
      await broadcastCountUpdated(tabId, queueState);
      return;
    }

    await pauseForPrioritizationRateLimit(tabId);

    if (run.cancelled) {
      continue;
    }

    const eligibleItems = getAiPrioritizationEligibleItems(tabId);

    if (!eligibleItems.length) {
      const completedState = await setPrioritizationQueueState(tabId, {
        phase: PRIORITIZATION_QUEUE_PHASES.completed,
        retryAfterUntil: null,
        lastError: null,
        lastRequestAt: new Date().toISOString(),
        totalPosts: 0,
        processedPosts: 0,
        selectedCount: 0,
        attempts: 0,
        lastMessage: COPY_TEXT.prioritization.noCandidates,
      });
      await broadcastAiActivity(tabId, COPY_TEXT.prioritization.noCandidates);
      await broadcastCountUpdated(tabId, completedState);
      return;
    }

    const attempts = Math.max(Number(queue.attempts || 0), 0) + 1;
    const processingState = await setPrioritizationQueueState(tabId, {
      phase: PRIORITIZATION_QUEUE_PHASES.running,
      retryAfterUntil: null,
      lastError: null,
      lastRequestAt: queue.lastRequestAt || new Date().toISOString(),
      totalPosts: eligibleItems.length,
      processedPosts: eligibleItems.length,
      selectedCount: 0,
      attempts,
      lastMessage: COPY_TEXT.prioritization.running,
    });
    await broadcastAiActivity(tabId, COPY_TEXT.prioritization.running);
    await broadcastCountUpdated(tabId, processingState);

    logServiceWorkerEvent("ai-prioritization-request-started", {
      tabId,
      attempts,
      candidateCount: eligibleItems.length,
    });

    try {
      const result = await prioritizeInterestedPostsBulk(eligibleItems, {
        apiKey: config.apiKey,
        model: prioritizationConfig.model,
        systemInstruction: prioritizationConfig.systemInstruction,
      });

      if (run.cancelled) {
        return;
      }

      await applyRankingBatch(tabId, result.rankings);
      const completedState = await setPrioritizationQueueState(tabId, {
        phase: PRIORITIZATION_QUEUE_PHASES.completed,
        retryAfterUntil: null,
        lastError: null,
        lastRequestAt: new Date().toISOString(),
        totalPosts: eligibleItems.length,
        processedPosts: eligibleItems.length,
        selectedCount: result.rankings.length,
        attempts,
        lastMessage:
          result.rankings.length > 0
            ? COPY_TEXT.prioritization.prioritizationCompleted(
                result.rankings.length,
                eligibleItems.length
              )
            : COPY_TEXT.prioritization.noCandidates,
      });

      await broadcastAiActivity(
        tabId,
        result.rankings.length > 0
          ? COPY_TEXT.prioritization.prioritizationCompleted(
              result.rankings.length,
              eligibleItems.length
            )
          : COPY_TEXT.prioritization.noCandidates
      );
      await broadcastCountUpdated(tabId, completedState);
      logServiceWorkerEvent("ai-prioritization-completed", {
        tabId,
        attempts,
        candidateCount: eligibleItems.length,
        selectedCount: result.rankings.length,
      });
      return;
    } catch (error) {
      const normalizedError = normalizeAiError(error);
      const shouldRetry = shouldRetryGeminiError(normalizedError, attempts);

      if (!shouldRetry) {
        const failedState = await setPrioritizationQueueState(tabId, {
          phase: PRIORITIZATION_QUEUE_PHASES.failed,
          retryAfterUntil: null,
          lastError: normalizedError.message,
          lastRequestAt: new Date().toISOString(),
          totalPosts: eligibleItems.length,
          processedPosts: eligibleItems.length,
          selectedCount: 0,
          attempts,
          lastMessage: COPY_TEXT.prioritization.failed,
        });
        logServiceWorkerEvent("ai-prioritization-failed", {
          tabId,
          attempts,
          message: normalizedError.message,
          kind: normalizedError.kind,
        });
        await broadcastAiActivity(tabId, COPY_TEXT.prioritization.failed);
        await broadcastCountUpdated(tabId, failedState);
        return;
      }

      const retryDelayMs = getRetryDelayMs(normalizedError, attempts);
      const retryUntil = new Date(Date.now() + retryDelayMs).toISOString();
      const queueState = await setPrioritizationQueueState(tabId, {
        phase: PRIORITIZATION_QUEUE_PHASES.backingOff,
        retryAfterUntil: retryUntil,
        lastError: normalizedError.message,
        lastRequestAt: new Date().toISOString(),
        totalPosts: eligibleItems.length,
        processedPosts: eligibleItems.length,
        selectedCount: 0,
        attempts,
        lastMessage: COPY_TEXT.prioritization.backingOff(Math.ceil(retryDelayMs / 1000)),
      });
      logServiceWorkerEvent("ai-prioritization-backoff", {
        tabId,
        attempts,
        retryDelayMs,
        retryUntil,
        message: normalizedError.message,
        kind: normalizedError.kind,
      });
      await broadcastAiActivity(
        tabId,
        COPY_TEXT.prioritization.backingOff(Math.ceil(retryDelayMs / 1000))
      );
      await broadcastCountUpdated(tabId, queueState);
      await schedulePrioritizationRetryAlarm(tabId, retryDelayMs);
      return;
    }
  }
}

async function pauseForRateLimit(tabId) {
  const state = getSerializableState(tabId);
  const retryAfterUntil = state.aiQueue?.retryAfterUntil;

  if (!retryAfterUntil) {
    return;
  }

  const waitMs = new Date(retryAfterUntil).getTime() - Date.now();

  if (waitMs > 0) {
    logServiceWorkerEvent("ai-validation-waiting", {
      tabId,
      waitMs,
      retryAfterUntil,
    });
    await delay(waitMs);
  }

  await setAiQueueState(tabId, {
    retryAfterUntil: null,
  });
}

async function pauseForPrioritizationRateLimit(tabId) {
  const state = getSerializableState(tabId);
  const retryAfterUntil = state.prioritizationQueue?.retryAfterUntil;

  if (!retryAfterUntil) {
    return;
  }

  const waitMs = new Date(retryAfterUntil).getTime() - Date.now();

  if (waitMs > 0) {
    logServiceWorkerEvent("ai-prioritization-waiting", {
      tabId,
      waitMs,
      retryAfterUntil,
    });
    await delay(waitMs);
  }

  await setPrioritizationQueueState(tabId, {
    retryAfterUntil: null,
  });
}

async function runEnrichment(tabId) {
  const run = { cancelled: false };
  activeEnrichments.set(tabId, run);

  try {
    const enrichedItems = getEnrichedItems(tabId);
    const authorBuckets = buildAuthorBuckets(enrichedItems);

    let processedAuthors = 0;
    let processedPosts = 0;

    for (const bucket of authorBuckets) {
      if (run.cancelled) {
        const cancelledState = await cancelEnrichment(tabId, COPY_TEXT.enrichment.cancelled);
        await broadcastCountUpdated(tabId, cancelledState);
        return;
      }

      const nextPostIndex = processedPosts + 1;
      let progressState = await updateEnrichmentProgress(tabId, {
        currentAuthor: bucket.author,
        currentPostIndex: nextPostIndex,
        lastMessage: COPY_TEXT.enrichment.resolvingAuthor(bucket.author),
      });
      await broadcastCountUpdated(tabId, progressState);

      const authorData = await resolveAuthorData(bucket, tabId);

      for (const itemIndex of bucket.indexes) {
        enrichedItems[itemIndex] = {
          ...enrichedItems[itemIndex],
          ...buildAuthorSignalPatch(authorData),
        };
      }

      processedAuthors += 1;
      processedPosts += bucket.indexes.length;

      progressState = await syncEnrichedItems(tabId, enrichedItems, {
        processedAuthors,
        processedPosts,
        currentAuthor: bucket.author,
        currentPostIndex: processedPosts,
        lastMessage: getAuthorResolutionMessage(bucket.author, authorData.cacheDisposition),
      });
      await broadcastCountUpdated(tabId, progressState);
    }

    const completedState = await completeEnrichment(
      tabId,
      enrichedItems,
      "Enriched export ready for download."
    );
    await broadcastCountUpdated(tabId, completedState);
  } catch (error) {
    const failedState = await failEnrichment(tabId, error.message || COPY_TEXT.enrichment.failed);
    await broadcastCountUpdated(tabId, failedState);
    logServiceWorkerEvent("enrichment-failed", {
      tabId,
      error: error.message,
    });
  } finally {
    activeEnrichments.delete(tabId);
  }
}

function buildAuthorBuckets(items) {
  const buckets = new Map();

  items.forEach((item, index) => {
    const cacheKey = buildAuthorCacheKey({
      profileUrl: item.author_profile_url,
      author: item.author,
    });
    const fallbackKey = `item:${index}`;
    const mapKey = cacheKey || fallbackKey;

    if (!buckets.has(mapKey)) {
      buckets.set(mapKey, {
        author: item.author || `Author ${index + 1}`,
        profileUrl: item.author_profile_url || null,
        cacheKey,
        fallbackAuthorKey: buildAuthorCacheKey({ author: item.author }),
        indexes: [],
      });
    }

    buckets.get(mapKey).indexes.push(index);
  });

  return Array.from(buckets.values());
}

function countDistinctAuthors(items) {
  return buildAuthorBuckets(items).length;
}

async function resolveAuthorData(bucket, tabId) {
  const cacheEntry = await findAuthorCacheEntry(bucket, tabId);

  if (cacheEntry) {
    logServiceWorkerEvent("author-cache-hit", {
      tabId,
      author: bucket.author,
      cacheKey: cacheEntry.cacheKey,
    });
    return { ...cacheEntry.entry, source: "cache", cacheDisposition: "cache-hit" };
  }

  logServiceWorkerEvent("author-cache-miss", {
    tabId,
    author: bucket.author,
    profileUrl: bucket.profileUrl,
  });

  if (!bucket.profileUrl) {
    return {
      role: null,
      followers: null,
      source: "fallback",
      cacheDisposition: "skipped-empty",
    };
  }

  const profileSignals = await extractProfileSignals(bucket.profileUrl);
  const entry = {
    author: bucket.author,
    normalized_author: normalizeAuthorName(bucket.author),
    profile_url: bucket.profileUrl,
    role: profileSignals.role,
    followers: profileSignals.followers,
    resolved_at: new Date().toISOString(),
  };

  if (!hasCacheableAuthorSignals(entry)) {
    logServiceWorkerEvent("author-cache-skipped-empty", {
      tabId,
      author: bucket.author,
      profileUrl: bucket.profileUrl,
    });
    return { ...entry, source: "profile", cacheDisposition: "skipped-empty" };
  }

  await upsertAuthorCacheEntry(bucket, {
    ...entry,
    ...buildAuthorSignalPatch(entry),
  });

  return { ...entry, source: "profile", cacheDisposition: "cached" };
}

async function findAuthorCacheEntry(bucket, tabId) {
  const stored = await chrome.storage.local.get(STORAGE_KEYS.authorCache);
  const cache = stored[STORAGE_KEYS.authorCache] || {};
  const cacheKeys = [bucket.cacheKey, bucket.fallbackAuthorKey].filter(Boolean);
  const emptyCacheKeys = [];

  for (const cacheKey of cacheKeys) {
    const entry = cache[cacheKey];

    if (!entry) {
      continue;
    }

    if (!isEmptyAuthorCacheEntry(entry)) {
      return { cacheKey, entry };
    }

    emptyCacheKeys.push(cacheKey);
  }

  if (emptyCacheKeys.length) {
    for (const cacheKey of emptyCacheKeys) {
      delete cache[cacheKey];
    }

    await chrome.storage.local.set({
      [STORAGE_KEYS.authorCache]: cache,
    });
    logServiceWorkerEvent("author-cache-empty-entry-evicted", {
      tabId,
      author: bucket.author,
      cacheKeys: emptyCacheKeys,
    });
  }

  return null;
}

function getAuthorResolutionMessage(author, cacheDisposition) {
  if (cacheDisposition === "cache-hit") {
    return `Cache hit for ${author}.`;
  }

  if (cacheDisposition === "skipped-empty") {
    return `No cacheable author signals for ${author}. Will retry on a future run.`;
  }

  return `Profile resolved for ${author}.`;
}

async function upsertAuthorCacheEntry(bucket, entry) {
  const stored = await chrome.storage.local.get(STORAGE_KEYS.authorCache);
  const cache = stored[STORAGE_KEYS.authorCache] || {};

  if (bucket.cacheKey) {
    cache[bucket.cacheKey] = entry;
  }

  if (bucket.fallbackAuthorKey) {
    cache[bucket.fallbackAuthorKey] = entry;
  }

  await chrome.storage.local.set({
    [STORAGE_KEYS.authorCache]: cache,
  });
}

async function extractProfileSignals(profileUrl) {
  const profileTab = await chrome.tabs.create({
    url: profileUrl,
    active: false,
  });

  try {
    await waitForTabLoad(profileTab.id);
    await delay(800);

    const response = await chrome.tabs.sendMessage(profileTab.id, {
      type: MESSAGE_TYPES.profileExtractRequest,
    });

    if (!response?.ok) {
      throw new Error(response?.error || "Profile extraction failed.");
    }

    return response.profile;
  } finally {
    await chrome.tabs.remove(profileTab.id).catch(() => {});
  }
}

function waitForTabLoad(tabId) {
  return new Promise((resolve, reject) => {
    const timeoutId = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(handleUpdated);
      reject(new Error("Timed out waiting for profile tab."));
    }, 20000);

    function handleUpdated(updatedTabId, changeInfo) {
      if (updatedTabId !== tabId || changeInfo.status !== "complete") {
        return;
      }

      clearTimeout(timeoutId);
      chrome.tabs.onUpdated.removeListener(handleUpdated);
      resolve();
    }

    chrome.tabs.onUpdated.addListener(handleUpdated);
  });
}

async function downloadJsonExport({ items, filename }) {
  const json = serializeExportItems(items);
  const dataUrl = `data:application/json;charset=utf-8,${encodeURIComponent(json)}`;
  const downloadId = await chrome.downloads.download({
    url: dataUrl,
    filename,
    saveAs: true,
  });

  await chrome.storage.local.set({
    [STORAGE_KEYS.lastExportAt]: new Date().toISOString(),
  });

  return {
    ok: true,
    downloadId,
    filename,
    count: items.length,
  };
}

function normalizeAiError(error) {
  if (error?.kind) {
    return error;
  }

  const nextError = new Error(error?.message || "Unexpected AI validation error.");
  nextError.kind = "network-error";
  return nextError;
}

function isRetryableAiError(error) {
  return ["rate-limited", "quota-exhausted", "network-error", "server-error"].includes(error?.kind);
}

function buildRetryAfterUntil(retryAfterMs) {
  if (typeof retryAfterMs !== "number" || !Number.isFinite(retryAfterMs) || retryAfterMs <= 0) {
    return null;
  }

  return new Date(Date.now() + retryAfterMs).toISOString();
}

async function scheduleValidationRetryAlarm(tabId, delayMs) {
  const alarmName = `${AI_RETRY_ALARM_PREFIX}${tabId}`;
  const delayMinutes = Math.max(1 / 60, delayMs / 60000);

  await chrome.alarms.create(alarmName, {
    delayInMinutes: delayMinutes,
  });

  logServiceWorkerEvent("ai-validation-alarm-scheduled", {
    tabId,
    alarmName,
    delayMs,
    delayMinutes,
  });
}

async function schedulePrioritizationRetryAlarm(tabId, delayMs) {
  const alarmName = `${PRIORITIZATION_RETRY_ALARM_PREFIX}${tabId}`;
  const delayMinutes = Math.max(1 / 60, delayMs / 60000);

  await chrome.alarms.create(alarmName, {
    delayInMinutes: delayMinutes,
  });

  logServiceWorkerEvent("ai-prioritization-alarm-scheduled", {
    tabId,
    alarmName,
    delayMs,
    delayMinutes,
  });
}

function delay(ms) {
  if (!ms || ms <= 0) {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

