import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { loadAnswers, loadQuestions } from "./data";
import { gradeAnswer } from "./grader";

// Default pacing between API requests: 5000 ms (12 requests/min, safely under free tier limits).
// Override with EVAL_DELAY_MS environment variable if desired.
const REQUEST_DELAY_MS = Number(process.env.EVAL_DELAY_MS ?? 5000);
const MAX_ATTEMPTS = 5;
const RESULTS_DIR = "results";
const RESULTS_FILE = `${RESULTS_DIR}/latest.json`;
const META_FILE = `${RESULTS_DIR}/.eval_meta.json`;

// Active model identifier for resume validation
const CURRENT_MODEL_SPEC = process.env.MODEL ?? "google:gemini-2.5-flash-lite";

export type EvalResultItem = {
  id: string;
  professorScore: number;
  aiScore: number | null;
  raw: string;
  latencyMs?: number;
};

type EvalMeta = {
  model: string;
  startedAt: string;
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseRetryDelayMs(error: unknown): number | null {
  const message = error instanceof Error ? error.message : String(error);
  // Match "Please retry in X.XXs" or "retryDelay": "Xs"
  const secMatch = message.match(/retry in\s+([\d.]+)\s*s/i) || message.match(/retryDelay["']?\s*:\s*["']?(\d+)\s*s/i);
  if (secMatch) {
    const seconds = parseFloat(secMatch[1]);
    if (!Number.isNaN(seconds) && seconds > 0) {
      return Math.ceil(seconds * 1000);
    }
  }
  return null;
}

function isRateLimitError(error: unknown): boolean {
  if (!error) return false;
  const str = error instanceof Error ? `${error.name} ${error.message}` : String(error);
  return str.includes("429") || str.includes("RESOURCE_EXHAUSTED") || str.includes("Quota exceeded") || str.includes("rate-limit");
}

function loadExistingResults(): Map<string, EvalResultItem> {
  const map = new Map<string, EvalResultItem>();

  // If FORCE_FRESH=true is specified, always start clean
  if (process.env.FORCE_FRESH === "true") {
    console.log("FORCE_FRESH=true detected. Starting fresh evaluation...");
    return map;
  }

  // Check metadata to ensure results belong to the same model configuration
  if (existsSync(META_FILE)) {
    try {
      const meta: EvalMeta = JSON.parse(readFileSync(META_FILE, "utf8"));
      if (meta.model !== CURRENT_MODEL_SPEC) {
        console.warn(`\n[Notice] Existing results in ${RESULTS_FILE} were generated using "${meta.model}", but current MODEL is "${CURRENT_MODEL_SPEC}".`);
        console.warn(`Configuration changed: discarding old results and starting a fresh evaluation.\n`);
        return map;
      }
    } catch {
      console.warn("\n[Notice] Could not parse eval metadata. Starting a fresh evaluation for safety.\n");
      return map;
    }
  } else if (existsSync(RESULTS_FILE)) {
    // If results exist but no metadata file exists, we cannot verify what model created them.
    // As required: do not silently reuse unverifiable results.
    console.warn(`\n[Notice] Existing ${RESULTS_FILE} has no provenance metadata.`);
    console.warn(`Cannot verify which model produced existing results. Starting fresh evaluation.\n`);
    return map;
  }

  if (!existsSync(RESULTS_FILE)) {
    return map;
  }

  try {
    const raw = readFileSync(RESULTS_FILE, "utf8").trim();
    if (!raw) return map;
    const items = JSON.parse(raw);
    if (Array.isArray(items)) {
      for (const item of items) {
        if (item && typeof item.id === "string") {
          map.set(item.id, item);
        }
      }
    }
  } catch {
    // If unparseable, start fresh
  }
  return map;
}

function saveMeta(): void {
  mkdirSync(RESULTS_DIR, { recursive: true });
  const meta: EvalMeta = {
    model: CURRENT_MODEL_SPEC,
    startedAt: new Date().toISOString(),
  };
  writeFileSync(META_FILE, JSON.stringify(meta, null, 2));
}

function saveResults(items: EvalResultItem[]): void {
  mkdirSync(RESULTS_DIR, { recursive: true });
  writeFileSync(RESULTS_FILE, JSON.stringify(items, null, 2));
}

const questions = loadQuestions();
const answers = loadAnswers();

const resultsMap = loadExistingResults();
const totalAnswers = answers.length;
const startEvalTime = Date.now();

// Save metadata for provenance tracking
saveMeta();

console.log(`Active model: ${CURRENT_MODEL_SPEC}`);
console.log(`Loaded ${questions.length} questions and ${totalAnswers} answers.`);
if (resultsMap.size > 0) {
  console.log(`Resuming evaluation from ${resultsMap.size} existing matching records in ${RESULTS_FILE}...`);
} else {
  console.log(`Starting fresh evaluation.`);
}
console.log(`Request pacing: ${REQUEST_DELAY_MS} ms between calls.\n`);

let newlyGradedCount = 0;

for (let i = 0; i < answers.length; i++) {
  const a = answers[i];
  const question = questions.find((q) => q.id === a.questionId)!;

  // Skip if already evaluated successfully (has a non-null score)
  const existing = resultsMap.get(a.id);
  if (existing && existing.aiScore !== null) {
    process.stdout.write(`[${i + 1}/${totalAnswers}] Skipping ${a.id} (already graded: score=${existing.aiScore})\n`);
    continue;
  }

  let attempt = 0;
  let graded = false;

  while (attempt < MAX_ATTEMPTS && !graded) {
    attempt++;
    const callStart = Date.now();
    try {
      const result = await gradeAnswer(question, a.answer);
      const latencyMs = Date.now() - callStart;

      const evalItem: EvalResultItem = {
        id: a.id,
        professorScore: a.professorScore,
        aiScore: result.score,
        raw: result.raw,
        latencyMs,
      };

      resultsMap.set(a.id, evalItem);
      // Persist in stable order matching answers.jsonl
      const orderedResults = answers
        .map((ans) => resultsMap.get(ans.id))
        .filter((item): item is EvalResultItem => Boolean(item));
      saveResults(orderedResults);

      newlyGradedCount++;
      graded = true;
      process.stdout.write(`[${i + 1}/${totalAnswers}] Graded ${a.id}: AI=${result.score} (Prof=${a.professorScore}) [${latencyMs}ms]\n`);
    } catch (error) {
      const is429 = isRateLimitError(error);
      const suggestedDelay = parseRetryDelayMs(error);
      const backoffMs = suggestedDelay ?? Math.min(60000, 3000 * Math.pow(2, attempt));

      if (is429 && attempt < MAX_ATTEMPTS) {
        console.warn(`\n[Rate limit 429 on ${a.id}] Waiting ${Math.round(backoffMs / 1000)}s before retry ${attempt + 1}/${MAX_ATTEMPTS}...`);
        await sleep(backoffMs);
      } else {
        const errorMsg = error instanceof Error ? error.message : String(error);
        console.error(`\n[Failed ${a.id} on attempt ${attempt}] ${errorMsg}`);
        if (attempt >= MAX_ATTEMPTS) {
          // Record failed entry so eval can proceed
          resultsMap.set(a.id, {
            id: a.id,
            professorScore: a.professorScore,
            aiScore: null,
            raw: `ERROR: ${errorMsg}`,
            latencyMs: Date.now() - callStart,
          });
          const orderedResults = answers
            .map((ans) => resultsMap.get(ans.id))
            .filter((item): item is EvalResultItem => Boolean(item));
          saveResults(orderedResults);
          break;
        }
      }
    }
  }

  // Pace next request if there are more answers to grade
  if (i < answers.length - 1 && REQUEST_DELAY_MS > 0) {
    await sleep(REQUEST_DELAY_MS);
  }
}

const totalTimeSec = ((Date.now() - startEvalTime) / 1000).toFixed(1);
const finalResults = answers
  .map((ans) => resultsMap.get(ans.id))
  .filter((item): item is EvalResultItem => Boolean(item));

console.log(`\n========================================`);
console.log(`Evaluation finished in ${totalTimeSec}s.`);
console.log(`Total graded: ${finalResults.length}/${totalAnswers} (${newlyGradedCount} in this run).`);
console.log(`Saved to ${RESULTS_FILE}`);
console.log(`========================================\n`);
