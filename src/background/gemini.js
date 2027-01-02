import { DEFAULT_PRIORITIZATION_SYSTEM_INSTRUCTION } from "../shared/default-prioritization-system-instruction.js";
import {
  AI_DEFAULT_CONFIG,
  AI_PRIORITIZATION_DEFAULT_CONFIG,
  AI_RATE_LIMIT,
  AI_STATUS,
  STORAGE_KEYS,
} from "../shared/constants.js";

const GEMINI_API_ROOT = "https://generativelanguage.googleapis.com/v1beta/models";

export async function getAiConfig() {
  const stored = await chrome.storage.local.get(STORAGE_KEYS.aiConfig);
  return normalizeAiConfig(stored[STORAGE_KEYS.aiConfig]);
}

export async function saveAiConfig(configPatch) {
  const nextConfig = normalizeAiConfig(configPatch);

  await chrome.storage.local.set({
    [STORAGE_KEYS.aiConfig]: nextConfig,
  });

  return nextConfig;
}

export async function getAiPrioritizationConfig() {
  const stored = await chrome.storage.local.get(STORAGE_KEYS.aiPrioritizationConfig);
  return normalizeAiPrioritizationConfig(stored[STORAGE_KEYS.aiPrioritizationConfig]);
}

export async function saveAiPrioritizationConfig(configPatch) {
  const nextConfig = normalizeAiPrioritizationConfig(configPatch);

  await chrome.storage.local.set({
    [STORAGE_KEYS.aiPrioritizationConfig]: nextConfig,
  });

  return nextConfig;
}

export function normalizeAiConfig(config) {
  const systemInstruction = normalizeSystemInstruction(config?.systemInstruction);

  return {
    enabled: Boolean(config?.enabled),
    apiKey: String(config?.apiKey || "").trim(),
    model: String(config?.model || AI_DEFAULT_CONFIG.model).trim(),
    systemInstruction,
  };
}

export function normalizeAiPrioritizationConfig(config) {
  const systemInstruction = normalizePrioritizationInstruction(config?.systemInstruction);

  return {
    model: String(config?.model || AI_PRIORITIZATION_DEFAULT_CONFIG.model).trim(),
    systemInstruction,
  };
}

function normalizeSystemInstruction(systemInstruction) {
  const trimmedInstruction = String(systemInstruction || "").trim();

  if (!trimmedInstruction) {
    return AI_DEFAULT_CONFIG.systemInstruction;
  }

  return trimmedInstruction;
}

function normalizePrioritizationInstruction(systemInstruction) {
  const trimmedInstruction = String(systemInstruction || "").trim();

  if (!trimmedInstruction) {
    return DEFAULT_PRIORITIZATION_SYSTEM_INSTRUCTION;
  }

  return trimmedInstruction;
}

export function getAiConfigError(config) {
  if (!config.enabled) {
    return "AI validation is disabled.";
  }

  if (!config.apiKey) {
    return "Gemini API key is missing.";
  }

  if (!config.model) {
    return "Gemini model is missing.";
  }

  if (!config.systemInstruction) {
    return "Gemini system instruction is missing.";
  }

  return null;
}

export function getAiPrioritizationConfigError(validationConfig, prioritizationConfig) {
  if (!validationConfig.enabled) {
    return "AI validation is disabled.";
  }

  if (!validationConfig.apiKey) {
    return "Gemini API key is missing.";
  }

  if (!prioritizationConfig.model) {
    return "Gemini model is missing.";
  }

  if (!prioritizationConfig.systemInstruction) {
    return "Gemini system instruction is missing.";
  }

  return null;
}

export async function validatePostInterest(item, config, options = {}) {
  const fetchImpl = options.fetchImpl || fetch;
  const response = await fetchImpl(
    `${GEMINI_API_ROOT}/${encodeURIComponent(config.model)}:generateContent?key=${encodeURIComponent(config.apiKey)}`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(buildGeminiRequest(item, config.systemInstruction)),
    }
  );

  if (!response.ok) {
    throw await buildGeminiError(response);
  }

  const payload = await response.json();
  const decision = parseGeminiDecision(payload);

  return {
    status: decision,
    error: null,
    rawText: extractCandidateText(payload),
  };
}

export async function validatePostsInterestBulk(items, config, options = {}) {
  const fetchImpl = options.fetchImpl || fetch;
  const response = await fetchImpl(
    `${GEMINI_API_ROOT}/${encodeURIComponent(config.model)}:generateContent?key=${encodeURIComponent(config.apiKey)}`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(buildGeminiBulkRequest(items, config.systemInstruction)),
    }
  );

  if (!response.ok) {
    throw await buildGeminiError(response);
  }

  const payload = await response.json();
  const rawText = extractCandidateText(payload);
  const interestedIds = parseGeminiBulkDecision(
    rawText,
    items.map((item) => item.fingerprint)
  );

  return {
    interestedIds,
    rawText,
  };
}

export async function prioritizeInterestedPostsBulk(items, config, options = {}) {
  const fetchImpl = options.fetchImpl || fetch;
  const response = await fetchImpl(
    `${GEMINI_API_ROOT}/${encodeURIComponent(config.model)}:generateContent?key=${encodeURIComponent(config.apiKey)}`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(buildGeminiPrioritizationBulkRequest(items, config.systemInstruction)),
    }
  );

  if (!response.ok) {
    throw await buildGeminiError(response);
  }

  const payload = await response.json();
  const rawText = extractCandidateText(payload);
  const rankings = parseGeminiPrioritizationDecision(
    rawText,
    items.map((item) => item.fingerprint)
  );

  return {
    rankings,
    rawText,
  };
}

export function buildValidationResult(status, attempts, error = null, options = {}) {
  const retryAfterMs =
    typeof options.retryAfterMs === "number" && Number.isFinite(options.retryAfterMs)
      ? options.retryAfterMs
      : null;

  return {
    status,
    source: "gemini",
    attempts,
    validated_at: new Date().toISOString(),
    error,
    retry_after_ms: retryAfterMs,
    retry_after_until: options.retryAfterUntil || null,
  };
}

export function getRetryDelayMs(error, attemptNumber) {
  if (error?.kind === "quota-exhausted") {
    return AI_RATE_LIMIT.quotaCooldownMs + 5000;
  }

  if (error?.kind === "rate-limited") {
    const baseDelay = error.retryAfterMs || 60000;
    return baseDelay + 5000;
  }

  if (error?.kind === "network-error") {
    return AI_RATE_LIMIT.defaultBackoffMs * Math.max(1, attemptNumber) + 5000;
  }

  if (error?.kind === "server-error") {
    return AI_RATE_LIMIT.defaultBackoffMs * Math.max(1, attemptNumber) + 5000;
  }

  return 0;
}

export function shouldRetryGeminiError(error, attempts) {
  if (attempts >= AI_RATE_LIMIT.maxAttempts) {
    return false;
  }

  return ["rate-limited", "quota-exhausted", "network-error", "server-error"].includes(error?.kind);
}

function buildGeminiRequest(item, systemInstruction) {
  return {
    system_instruction: {
      parts: [{ text: systemInstruction }],
    },
    generationConfig: {
      temperature: 0,
      responseMimeType: "text/plain",
    },
    contents: [
      {
        role: "user",
        parts: [
          {
            text: [
              "Decide if this LinkedIn post is interesting for our profile to comment on.",
              "Return only one token: interested or not_interested.",
              "",
              `author: ${item.author || ""}`,
              `reposted_by: ${item.reposted_by || ""}`,
              `posted_time: ${item.posted_time || ""}`,
              `type: ${item.type || ""}`,
              `post_text: ${item.post_text || ""}`,
            ].join("\n"),
          },
        ],
      },
    ],
  };
}

function buildGeminiBulkRequest(items, systemInstruction) {
  return {
    system_instruction: {
      parts: [{ text: systemInstruction }],
    },
    generationConfig: {
      temperature: 0,
      responseMimeType: "application/json",
    },
    contents: [
      {
        role: "user",
        parts: [
          {
            text: [
              "Decide which LinkedIn posts are interesting for our profile to comment on.",
              'Return valid JSON only in this exact shape: {"interested_ids":["fingerprint-1"]}.',
              "Do not include explanations, markdown, or extra keys.",
              "If none are interesting, return an empty interested_ids array.",
              "",
              JSON.stringify({
                posts: items.map((item) => ({
                  fingerprint: item.fingerprint,
                  author: item.author || "",
                  reposted_by: item.reposted_by || "",
                  posted_time: item.posted_time || "",
                  type: item.type || "",
                  post_text: item.post_text || "",
                })),
              }),
            ].join("\n"),
          },
        ],
      },
    ],
  };
}

function buildGeminiPrioritizationBulkRequest(items, systemInstruction) {
  return {
    system_instruction: {
      parts: [{ text: systemInstruction }],
    },
    generationConfig: {
      temperature: 0,
      responseMimeType: "application/json",
    },
    contents: [
      {
        role: "user",
        parts: [
          {
            text: [
              "Prioritize these LinkedIn posts for the first comment to write.",
              'Return valid JSON only in this exact shape: {"rankings":[{"fingerprint":"fp-1","ranking":1}]}.',
              "Do not include explanations, markdown, or extra keys.",
              "Use only the interested posts already passed from the validation step.",
              "If there are 5 or more candidates, return exactly five rankings 1 through 5.",
              "If there are 1 to 4 candidates, return exactly one ranking 1.",
              "Never invent fingerprints or duplicate rankings.",
              "",
              JSON.stringify({
                posts: items.map((item) => ({
                  fingerprint: item.fingerprint,
                  author: item.author || "",
                  author_profile_url: item.author_profile_url || "",
                  author_network_proximity: item.author_network_proximity || "",
                  reposted_by: item.reposted_by || "",
                  posted_time: item.posted_time || "",
                  post_text: item.post_text || "",
                  comment_count: normalizeOptionalNumber(item.comment_count),
                  reaction_count: normalizeOptionalNumber(item.reaction_count),
                  author_role: item.author_role || "",
                  author_followers: normalizeOptionalNumber(item.author_followers),
                  author_weight: item.author_weight || "",
                  interest_validation: item.interest_validation
                    ? {
                        status: item.interest_validation.status || "",
                      }
                    : null,
                })),
              }),
            ].join("\n"),
          },
        ],
      },
    ],
  };
}

function parseGeminiDecision(payload) {
  const normalized = extractCandidateText(payload).trim().toLowerCase();

  if (normalized === AI_STATUS.interested || normalized === "interesa") {
    return AI_STATUS.interested;
  }

  if (normalized === AI_STATUS.notInterested || normalized === "no_interesa") {
    return AI_STATUS.notInterested;
  }

  const error = new Error(`Unexpected Gemini decision: ${normalized || "<empty>"}`);
  error.kind = "parse-error";
  throw error;
}

function parseGeminiBulkDecision(rawText, knownIds) {
  let parsed;

  try {
    parsed = JSON.parse(rawText);
  } catch {
    const error = new Error(`Unexpected Gemini bulk payload: ${rawText || "<empty>"}`);
    error.kind = "parse-error";
    throw error;
  }

  if (!Array.isArray(parsed?.interested_ids)) {
    const error = new Error("Gemini bulk response must include interested_ids array.");
    error.kind = "parse-error";
    throw error;
  }

  const knownIdSet = new Set(knownIds);
  const dedupedIds = [];
  const seen = new Set();

  for (const value of parsed.interested_ids) {
    const fingerprint = String(value || "").trim();

    if (!fingerprint || seen.has(fingerprint)) {
      continue;
    }

    seen.add(fingerprint);

    if (!knownIdSet.has(fingerprint)) {
      continue;
    }

    dedupedIds.push(fingerprint);
  }

  return dedupedIds;
}

function parseGeminiPrioritizationDecision(rawText, knownIds) {
  let parsed;

  try {
    parsed = JSON.parse(rawText);
  } catch {
    const error = new Error(`Unexpected Gemini prioritization payload: ${rawText || "<empty>"}`);
    error.kind = "parse-error";
    throw error;
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    const error = new Error("Gemini prioritization response must be a JSON object.");
    error.kind = "parse-error";
    throw error;
  }

  const parsedKeys = Object.keys(parsed);
  if (parsedKeys.length !== 1 || parsedKeys[0] !== "rankings") {
    const error = new Error("Gemini prioritization response must contain only rankings.");
    error.kind = "parse-error";
    throw error;
  }

  if (!Array.isArray(parsed.rankings)) {
    const error = new Error("Gemini prioritization response must include rankings array.");
    error.kind = "parse-error";
    throw error;
  }

  const knownIdSet = new Set(knownIds);
  const expectedCount = knownIds.length >= 5 ? 5 : knownIds.length > 0 ? 1 : 0;
  const expectedRanks = knownIds.length >= 5 ? [1, 2, 3, 4, 5] : knownIds.length > 0 ? [1] : [];
  const rankings = [];
  const seenFingerprints = new Set();
  const seenRanks = new Set();

  for (const entry of parsed.rankings) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      const error = new Error("Gemini prioritization ranking entries must be objects.");
      error.kind = "parse-error";
      throw error;
    }

    const entryKeys = Object.keys(entry).sort().join(",");
    if (entryKeys !== "fingerprint,ranking") {
      const error = new Error(
        "Gemini prioritization ranking entries must contain fingerprint and ranking only."
      );
      error.kind = "parse-error";
      throw error;
    }

    const fingerprint = String(entry.fingerprint || "").trim();
    if (!fingerprint) {
      const error = new Error("Gemini prioritization ranking entries must include a fingerprint.");
      error.kind = "parse-error";
      throw error;
    }

    if (!knownIdSet.has(fingerprint)) {
      const error = new Error(
        `Gemini prioritization returned unknown fingerprint: ${fingerprint}.`
      );
      error.kind = "parse-error";
      throw error;
    }

    if (seenFingerprints.has(fingerprint)) {
      const error = new Error(
        `Gemini prioritization returned duplicate fingerprint: ${fingerprint}.`
      );
      error.kind = "parse-error";
      throw error;
    }

    if (
      typeof entry.ranking !== "number" ||
      !Number.isInteger(entry.ranking) ||
      entry.ranking < 1
    ) {
      const error = new Error(
        `Gemini prioritization ranking must be a positive integer for ${fingerprint}.`
      );
      error.kind = "parse-error";
      throw error;
    }

    const ranking = entry.ranking;

    if (seenRanks.has(ranking)) {
      const error = new Error(`Gemini prioritization returned duplicate ranking: ${ranking}.`);
      error.kind = "parse-error";
      throw error;
    }

    seenFingerprints.add(fingerprint);
    seenRanks.add(ranking);
    rankings.push({ fingerprint, ranking });
  }

  if (rankings.length !== expectedCount) {
    const error = new Error(
      `Gemini prioritization must return exactly ${expectedCount} rankings for ${knownIds.length} candidates.`
    );
    error.kind = "parse-error";
    throw error;
  }

  const rankingSet = new Set(rankings.map((entry) => entry.ranking));
  const expectedSet = new Set(expectedRanks);

  if (
    rankingSet.size !== expectedSet.size ||
    expectedRanks.some((ranking) => !rankingSet.has(ranking))
  ) {
    const error = new Error(
      `Gemini prioritization must return rankings ${expectedRanks.join(", ")} only.`
    );
    error.kind = "parse-error";
    throw error;
  }

  return rankings.sort((left, right) => left.ranking - right.ranking);
}

function extractCandidateText(payload) {
  return (
    payload?.candidates?.[0]?.content?.parts
      ?.map((part) => part.text || "")
      .join(" ")
      .trim() || ""
  );
}

function normalizeOptionalNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

async function buildGeminiError(response) {
  let payload = null;

  try {
    payload = await response.json();
  } catch {
    payload = null;
  }

  const message = payload?.error?.message || `Gemini request failed with ${response.status}.`;
  const error = new Error(message);
  error.status = response.status;
  error.retryAfterMs = getRetryAfterMs(response, payload);

  if (response.status === 429) {
    error.kind = "rate-limited";
    return error;
  }

  if (response.status === 403 && /quota/i.test(payload?.error?.message || "")) {
    error.kind = "quota-exhausted";
    return error;
  }

  if (response.status >= 500) {
    error.kind = "server-error";
    return error;
  }

  error.kind = "request-error";
  return error;
}

function getRetryAfterMs(response, payload) {
  const retryAfter = response.headers.get("retry-after");

  if (retryAfter) {
    const parsedSeconds = Number.parseInt(retryAfter, 10);

    if (Number.isFinite(parsedSeconds)) {
      return parsedSeconds * 1000;
    }
  }

  const detailDelay =
    payload?.error?.details?.find((detail) => typeof detail?.retryDelay === "string")?.retryDelay ||
    null;

  const parsedDetailDelay = parseDurationToMs(detailDelay);

  if (parsedDetailDelay != null) {
    return parsedDetailDelay;
  }

  return parseRetryDelayFromMessage(payload?.error?.message || "");
}

function parseRetryDelayFromMessage(message) {
  const match = String(message || "").match(/retry in\s+([\d.]+)\s*s/i);

  if (!match) {
    return null;
  }

  const seconds = Number.parseFloat(match[1]);

  if (!Number.isFinite(seconds)) {
    return null;
  }

  return Math.ceil(seconds * 1000);
}

function parseDurationToMs(value) {
  const match = String(value || "").match(/^([\d.]+)s$/i);

  if (!match) {
    return null;
  }

  const seconds = Number.parseFloat(match[1]);

  if (!Number.isFinite(seconds)) {
    return null;
  }

  return Math.ceil(seconds * 1000);
}

