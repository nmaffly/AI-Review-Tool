import dotenv from "dotenv";
import express from "express";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

dotenv.config();

const OPENAI_SUMMARY_MODEL = "gpt-4.1-mini";
const OPENAI_DRAFT_MODEL = process.env.OPENAI_DRAFT_MODEL || "gpt-4.1-mini";
const ANTHROPIC_DRAFT_MODEL = process.env.ANTHROPIC_DRAFT_MODEL || "claude-sonnet-4-6";
const DRAFT_PROVIDER = process.env.DRAFT_PROVIDER || "openai";
const app = express();
const port = Number(process.env.PORT) || 3001;
const allowedOrigin = process.env.CORS_ORIGIN || "http://localhost:5173";
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cacheDir = path.join(__dirname, "..", "data");
const summaryCachePath = path.join(cacheDir, "summary-cache.json");
let summaryCache = null;
let cacheWriteQueue = Promise.resolve();
const OPENAI_MAX_RETRIES = 6;

app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", allowedOrigin);
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    return res.sendStatus(204);
  }

  return next();
});

app.use((req, res, next) => {
  console.log(`${new Date().toISOString()} ${req.method} ${req.originalUrl}`);
  next();
});

app.use(express.json({ limit: "2mb" }));

const requireEnv = (name) => {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
};

const formatSummary = (summary) => [
  `CITATION: ${summary.citation}`,
  `STUDY TYPE: ${summary.studyType}`,
  `OBJECTIVE: ${summary.objective}`,
  `METHODS: ${summary.methods}`,
  `KEY FINDINGS: ${summary.keyFindings}`,
  `CONCLUSIONS: ${summary.conclusions}`,
  `LIMITATIONS: ${summary.limitations}`,
  `RELEVANCE: ${summary.relevance.join(", ")}`,
].join("\n");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const parseRetryDelayMs = (response, data, attempt) => {
  const retryAfter = response.headers.get("retry-after");
  if (retryAfter) {
    const retrySeconds = Number(retryAfter);
    if (Number.isFinite(retrySeconds)) return Math.max(250, retrySeconds * 1000);
  }

  const message = data?.error?.message || "";
  const match = message.match(/try again in (\d+)\s*ms/i);
  if (match) return Math.max(250, Number(match[1]));

  return Math.min(1000 * 2 ** attempt, 15000);
};

const getCacheKey = ({ text }) =>
  createHash("sha256")
    .update(text)
    .digest("hex");

const loadSummaryCache = async () => {
  if (summaryCache) return summaryCache;

  await mkdir(cacheDir, { recursive: true });

  try {
    const raw = await readFile(summaryCachePath, "utf8");
    summaryCache = JSON.parse(raw);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    summaryCache = {};
  }

  return summaryCache;
};

const persistSummaryCache = async () => {
  await mkdir(cacheDir, { recursive: true });
  cacheWriteQueue = cacheWriteQueue.then(() =>
    writeFile(summaryCachePath, JSON.stringify(summaryCache, null, 2), "utf8")
  );
  return cacheWriteQueue;
};

const fetchOpenAiSummary = async ({ text, fileName, apiKey }) => {
  for (let attempt = 0; attempt <= OPENAI_MAX_RETRIES; attempt += 1) {
    const response = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: OPENAI_SUMMARY_MODEL,
        max_tokens: 3000,
        response_format: {
          type: "json_schema",
          json_schema: {
            name: "paper_summary",
            strict: true,
            schema: {
              type: "object",
              additionalProperties: false,
              properties: {
                citation: { type: "string" },
                studyType: { type: "string" },
                objective: { type: "string" },
                methods: { type: "string" },
                keyFindings: { type: "string" },
                conclusions: { type: "string" },
                limitations: { type: "string" },
                relevance: {
                  type: "array",
                  items: { type: "string" },
                },
              },
              required: [
                "citation",
                "studyType",
                "objective",
                "methods",
                "keyFindings",
                "conclusions",
                "limitations",
                "relevance",
              ],
            },
          },
        },
        messages: [
          {
            role: "system",
            content: "You are an expert research assistant. Return only the requested structured summary as valid JSON matching the provided schema.",
          },
          {
            role: "user",
            content: `Below is the extracted text from a journal article PDF${fileName ? ` named "${fileName}"` : ""}. Produce a detailed structured summary for use in a literature review.

--- BEGIN ARTICLE TEXT ---
${text}
--- END ARTICLE TEXT ---

Fill these fields:
- citation: First author last name et al., Year. Title. Journal name.
- studyType: e.g. RCT, cohort, cross-sectional, meta-analysis, case study, in vitro, animal model.
- objective: 1-2 sentences.
- methods: Key details on sample/population, interventions, measurements, and analysis in 3-5 sentences.
- keyFindings: Main results with specific data points, effect sizes, p-values, or confidence intervals where available in 4-8 sentences.
- conclusions: Authors' main conclusions in 2-3 sentences.
- limitations: Stated or apparent limitations in 1-3 sentences.
- relevance: Array of key themes or keywords this paper contributes to.`,
          },
        ],
      }),
    });

    const data = await response.json().catch(() => ({}));

    if (response.ok) return data;

    if (response.status === 429 && attempt < OPENAI_MAX_RETRIES) {
      const delayMs = parseRetryDelayMs(response, data, attempt);
      console.warn(`OpenAI rate limit hit. Retrying summary request in ${delayMs}ms.`);
      await sleep(delayMs);
      continue;
    }

    return {
      error: data?.error?.message || `OpenAI request failed with status ${response.status}.`,
      status: response.status,
    };
  }

  return {
    error: "OpenAI rate limit persisted after multiple retries.",
    status: 429,
  };
};

const fetchOpenAiDraft = async ({ prompt, apiKey }) => {
  const response = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: OPENAI_DRAFT_MODEL,
      max_tokens: 4000,
      messages: [
        {
          role: "system",
          content: "You are an expert academic writer drafting formal scientific review paper sections.",
        },
        { role: "user", content: prompt },
      ],
    }),
  });

  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    return {
      error: data?.error?.message || `OpenAI draft request failed with status ${response.status}.`,
      status: response.status,
    };
  }

  const content = data?.choices?.[0]?.message?.content || "";

  if (!content) {
    return {
      error: "OpenAI returned an empty draft.",
      status: 502,
    };
  }

  return { content };
};

const fetchAnthropicDraft = async ({ prompt, apiKey }) => {
  const response = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model: ANTHROPIC_DRAFT_MODEL,
      max_tokens: 4000,
      messages: [{ role: "user", content: prompt }],
    }),
  });

  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    return {
      error: data?.error?.message || `Anthropic request failed with status ${response.status}.`,
      status: response.status,
    };
  }

  const content = Array.isArray(data?.content)
    ? data.content.filter((c) => c.type === "text").map((c) => c.text).join("\n")
    : "";

  if (!content) {
    return {
      error: "Anthropic returned an empty draft.",
      status: 502,
    };
  }

  return { content };
};

app.get("/api/health", (_req, res) => {
  res.json({ ok: true });
});

app.get("/api/cache/stats", async (_req, res) => {
  try {
    const cache = await loadSummaryCache();
    res.json({ entries: Object.keys(cache).length });
  } catch (error) {
    res.status(500).json({ error: error.message || "Failed to load cache stats." });
  }
});

app.post("/api/summarize", async (req, res) => {
  const { text, fileName } = req.body ?? {};

  if (!text || typeof text !== "string") {
    return res.status(400).json({ error: "Missing article text." });
  }

  try {
    const cache = await loadSummaryCache();
    const cacheKey = getCacheKey({ text });
    const cached = cache[cacheKey];

    if (cached?.summary) {
      return res.json({
        summary: cached.summary,
        cacheHit: true,
        cachedAt: cached.cachedAt,
      });
    }

    const apiKey = requireEnv("OPENAI_API_KEY");
    const data = await fetchOpenAiSummary({ text, fileName, apiKey });

    if (data?.error) {
      return res.status(data.status || 500).json({ error: data.error });
    }

    const content = data?.choices?.[0]?.message?.content;
    if (!content) {
      return res.status(502).json({ error: "OpenAI returned an empty summary." });
    }

    let parsed;
    try {
      parsed = JSON.parse(content);
    } catch {
      return res.status(502).json({ error: "OpenAI returned malformed JSON." });
    }

    const summary = formatSummary(parsed);
    cache[cacheKey] = {
      fileName: fileName || "",
      summary,
      cachedAt: new Date().toISOString(),
    };
    await persistSummaryCache();

    return res.json({
      summary,
      cacheHit: false,
      cachedAt: cache[cacheKey].cachedAt,
    });
  } catch (error) {
    return res.status(500).json({ error: error.message || "Summary generation failed." });
  }
});

app.post("/api/draft", async (req, res) => {
  const { section, summaries, outlineText, previousSections } = req.body ?? {};

  if (!section?.title || !Array.isArray(summaries) || !outlineText) {
    return res.status(400).json({ error: "Missing draft inputs." });
  }

  const summaryBlock = summaries
    .map((s, i) => `=== SOURCE ${i + 1} ===\n${s.summary}`)
    .join("\n\n");

  const prompt = `You are an expert academic writer drafting a scientific review paper for peer-reviewed journal submission.

EXTRACTED SUMMARIES FROM ${summaries.length} SOURCE ARTICLES:
${summaryBlock}

FULL OUTLINE OF THE REVIEW:
${outlineText}

${previousSections ? `SECTIONS ALREADY DRAFTED:\n${previousSections}\n\n` : ""}YOUR TASK: Write the section titled "${section.title}".
${section.description ? `Section guidance: ${section.description}` : ""}

INSTRUCTIONS:
- Write in formal academic prose suitable for a peer-reviewed journal.
- SYNTHESIZE findings across sources thematically. Do NOT summarize papers one by one.
- Identify patterns of agreement, contradiction, and gaps in the literature.
- Use in-text citations in (Author et al., Year) format based on the CITATION lines above.
- Maintain logical flow and transitions to previously drafted sections.
- Aim for 400-800 words.
- Do NOT include a section heading - write only the body text.
- Write ONLY this section.`;

  try {
    if (DRAFT_PROVIDER === "anthropic") {
      const result = await fetchAnthropicDraft({
        prompt,
        apiKey: requireEnv("ANTHROPIC_API_KEY"),
      });

      if (!result.error) return res.json({ content: result.content, provider: "anthropic" });

      console.error("Anthropic draft request failed", {
        status: result.status,
        model: ANTHROPIC_DRAFT_MODEL,
        error: result.error,
      });

      return res.status(502).json({
        error: result.error,
        provider: "anthropic",
        upstreamStatus: result.status,
        model: ANTHROPIC_DRAFT_MODEL,
      });
    }

    const result = await fetchOpenAiDraft({
      prompt,
      apiKey: requireEnv("OPENAI_API_KEY"),
    });

    if (!result.error) return res.json({ content: result.content, provider: "openai" });

    console.error("OpenAI draft request failed", {
      status: result.status,
      model: OPENAI_DRAFT_MODEL,
      error: result.error,
    });

    return res.status(502).json({
      error: result.error,
      provider: "openai",
      upstreamStatus: result.status,
      model: OPENAI_DRAFT_MODEL,
    });
  } catch (error) {
    return res.status(500).json({ error: error.message || "Section drafting failed." });
  }
});

app.listen(port, () => {
  console.log(`API server listening on http://localhost:${port}`);
});
