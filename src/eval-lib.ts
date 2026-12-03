import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { loadAnswers, loadQuestions, type Question, type StudentAnswer } from "./data";
import { gradeAnswer, MalformedGradeOutputError, type GradeResult } from "./grader";

export const PROTECTED_BASELINE_RESULTS_FILE = path.resolve("results/latest.json");
export const DEFAULT_EVAL_RESULTS_DIR = "results/eval";

export type EvalResultItem = {
  id: string;
  professorScore: number;
  aiScore: number | null;
  raw: string;
  latencyMs?: number;
  errorType?: "malformed_output" | "api_error";
};

export type EvalMeta = {
  model: string;
  startedAt: string;
};

export type EvalDependencies = {
  gradeFn?: (question: Question, answer: string) => Promise<GradeResult>;
  sleepFn?: (ms: number) => Promise<void>;
  questions?: Question[];
  answers?: StudentAnswer[];
  env?: NodeJS.ProcessEnv;
};

export type EvalSummary = {
  resultsFile: string;
  metaFile: string;
  totalAnswers: number;
  newlyGradedCount: number;
  failedCount: number;
  results: EvalResultItem[];
};

export function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function parseRetryDelayMs(error: unknown): number | null {
  const message = error instanceof Error ? error.message : String(error);
  const secMatch =
    message.match(/retry in\s+([\d.]+)\s*s/i) || message.match(/retryDelay["']?\s*:\s*["']?(\d+)\s*s/i);
  if (secMatch) {
    const seconds = parseFloat(secMatch[1]);
    if (!Number.isNaN(seconds) && seconds > 0) {
      return Math.ceil(seconds * 1000);
    }
  }
  return null;
}

export function isRateLimitError(error: unknown): boolean {
  if (!error) return false;
  const str = error instanceof Error ? `${error.name} ${error.message}` : String(error);
  return (
    str.includes("429") ||
    str.includes("RESOURCE_EXHAUSTED") ||
    str.includes("Quota exceeded") ||
    str.includes("rate-limit")
  );
}

/**
 * Resolves the evaluation output directory from EVAL_RESULTS_DIR, defaulting to
 * a dedicated directory separate from the protected baseline `results/latest.json`.
 */
export function resolveEvalPaths(env: NodeJS.ProcessEnv = process.env): {
  resultsDir: string;
  resultsFile: string;
  metaFile: string;
} {
  const configuredDir = env.EVAL_RESULTS_DIR?.trim();
  const resultsDir = configuredDir && configuredDir.length > 0 ? configuredDir : DEFAULT_EVAL_RESULTS_DIR;
  const resultsFile = path.join(resultsDir, "latest.json");
  const metaFile = path.join(resultsDir, ".eval_meta.json");

  assertSafeEvalOutputPath(resultsFile);

  return { resultsDir, resultsFile, metaFile };
}

/**
 * Prevents overwriting the protected baseline results/latest.json file.
 */
export function assertSafeEvalOutputPath(targetFile: string): void {
  if (path.resolve(targetFile) === PROTECTED_BASELINE_RESULTS_FILE) {
    throw new Error(
      `Refusing to write to protected baseline file "${targetFile}". Set EVAL_RESULTS_DIR to a separate output directory (e.g. "${DEFAULT_EVAL_RESULTS_DIR}").`,
    );
  }
}

export function loadExistingResults(
  resultsFile: string,
  metaFile: string,
  currentModelSpec: string,
  forceFresh: boolean,
): Map<string, EvalResultItem> {
  const map = new Map<string, EvalResultItem>();

  if (forceFresh) {
    console.log("FORCE_FRESH=true detected. Starting fresh evaluation...");
    return map;
  }

  if (existsSync(metaFile)) {
    let meta: EvalMeta;
    try {
      meta = JSON.parse(readFileSync(metaFile, "utf8"));
    } catch {
      throw new Error(
        `Could not parse eval metadata at "${metaFile}". Refusing to overwrite existing results; set FORCE_FRESH=true or use a new EVAL_RESULTS_DIR.`,
      );
    }

    if (meta.model !== currentModelSpec) {
      throw new Error(
        `Existing results in "${resultsFile}" were generated using "${meta.model}", but current MODEL is "${currentModelSpec}". Refusing to overwrite or reuse mismatched results; set FORCE_FRESH=true or use a new EVAL_RESULTS_DIR.`,
      );
    }
  } else if (existsSync(resultsFile)) {
    throw new Error(
      `Existing "${resultsFile}" has no provenance metadata ("${metaFile}"). Refusing to overwrite or reuse unverifiable results; set FORCE_FRESH=true or use a new EVAL_RESULTS_DIR.`,
    );
  }

  if (!existsSync(resultsFile)) {
    return map;
  }

  try {
    const raw = readFileSync(resultsFile, "utf8").trim();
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
    throw new Error(
      `Could not parse existing results at "${resultsFile}". Refusing to overwrite; set FORCE_FRESH=true or use a new EVAL_RESULTS_DIR.`,
    );
  }

  return map;
}

function saveMeta(resultsDir: string, metaFile: string, modelSpec: string): void {
  mkdirSync(resultsDir, { recursive: true });
  const meta: EvalMeta = {
    model: modelSpec,
    startedAt: new Date().toISOString(),
  };
  writeFileSync(metaFile, JSON.stringify(meta, null, 2));
}

function saveResults(resultsDir: string, resultsFile: string, items: EvalResultItem[]): void {
  assertSafeEvalOutputPath(resultsFile);
  mkdirSync(resultsDir, { recursive: true });
  writeFileSync(resultsFile, JSON.stringify(items, null, 2));
}

export async function runEvaluation(deps: EvalDependencies = {}): Promise<EvalSummary> {
  const env = deps.env ?? process.env;
  const gradeFn = deps.gradeFn ?? gradeAnswer;
  const sleepFn = deps.sleepFn ?? defaultSleep;

  const requestDelayMs = Number(env.EVAL_DELAY_MS ?? 5000);
  const maxAttempts = 5;
  const currentModelSpec = env.MODEL ?? "google:gemini-2.5-flash-lite";
  const forceFresh = env.FORCE_FRESH === "true";

  const { resultsDir, resultsFile, metaFile } = resolveEvalPaths(env);

  const questions = deps.questions ?? loadQuestions();
  const answers = deps.answers ?? loadAnswers();

  const resultsMap = loadExistingResults(resultsFile, metaFile, currentModelSpec, forceFresh);
  const totalAnswers = answers.length;
  const startEvalTime = Date.now();

  saveMeta(resultsDir, metaFile, currentModelSpec);

  console.log(`Active model: ${currentModelSpec}`);
  console.log(`Output directory: ${resultsDir}`);
  console.log(`Loaded ${questions.length} questions and ${totalAnswers} answers.`);
  if (resultsMap.size > 0) {
    console.log(`Resuming evaluation from ${resultsMap.size} existing matching records in ${resultsFile}...`);
  } else {
    console.log("Starting fresh evaluation.");
  }
  console.log(`Request pacing: ${requestDelayMs} ms between calls.\n`);

  let newlyGradedCount = 0;
  let failedCount = 0;

  const persistOrdered = () => {
    const orderedResults = answers
      .map((ans) => resultsMap.get(ans.id))
      .filter((item): item is EvalResultItem => Boolean(item));
    saveResults(resultsDir, resultsFile, orderedResults);
  };

  for (let i = 0; i < answers.length; i++) {
    const a = answers[i];
    const question = questions.find((q) => q.id === a.questionId);
    if (!question) {
      throw new Error(`Unknown questionId "${a.questionId}" referenced by answer "${a.id}".`);
    }

    const existing = resultsMap.get(a.id);
    if (existing && existing.aiScore !== null) {
      process.stdout.write(`[${i + 1}/${totalAnswers}] Skipping ${a.id} (already graded: score=${existing.aiScore})\n`);
      continue;
    }

    let attempt = 0;
    let graded = false;

    while (attempt < maxAttempts && !graded) {
      attempt++;
      const callStart = Date.now();
      try {
        const result = await gradeFn(question, a.answer);
        const latencyMs = Date.now() - callStart;

        if (result.score === null) {
          throw new MalformedGradeOutputError("Grader returned null score.", result.raw);
        }

        const evalItem: EvalResultItem = {
          id: a.id,
          professorScore: a.professorScore,
          aiScore: result.score,
          raw: result.raw,
          latencyMs,
        };

        resultsMap.set(a.id, evalItem);
        persistOrdered();

        newlyGradedCount++;
        graded = true;
        process.stdout.write(
          `[${i + 1}/${totalAnswers}] Graded ${a.id}: AI=${result.score} (Prof=${a.professorScore}) [${latencyMs}ms]\n`,
        );
      } catch (error) {
        if (error instanceof MalformedGradeOutputError) {
          console.error(`\n[Malformed output on ${a.id}] ${error.reason}`);
          resultsMap.set(a.id, {
            id: a.id,
            professorScore: a.professorScore,
            aiScore: null,
            raw: error.raw,
            errorType: "malformed_output",
            latencyMs: Date.now() - callStart,
          });
          persistOrdered();
          failedCount++;
          break;
        }

        const is429 = isRateLimitError(error);
        const suggestedDelay = parseRetryDelayMs(error);
        const backoffMs = suggestedDelay ?? Math.min(60000, 3000 * Math.pow(2, attempt));

        if (is429 && attempt < maxAttempts) {
          console.warn(
            `\n[Rate limit 429 on ${a.id}] Waiting ${Math.round(backoffMs / 1000)}s before retry ${attempt + 1}/${maxAttempts}...`,
          );
          await sleepFn(backoffMs);
        } else {
          const errorMsg = error instanceof Error ? error.message : String(error);
          console.error(`\n[API/Network error on ${a.id} attempt ${attempt}] ${errorMsg}`);
          if (attempt >= maxAttempts) {
            resultsMap.set(a.id, {
              id: a.id,
              professorScore: a.professorScore,
              aiScore: null,
              raw: `ERROR: ${errorMsg}`,
              errorType: "api_error",
              latencyMs: Date.now() - callStart,
            });
            persistOrdered();
            failedCount++;
            break;
          }
        }
      }
    }

    if (i < answers.length - 1 && requestDelayMs > 0) {
      await sleepFn(requestDelayMs);
    }
  }

  const totalTimeSec = ((Date.now() - startEvalTime) / 1000).toFixed(1);
  const finalResults = answers
    .map((ans) => resultsMap.get(ans.id))
    .filter((item): item is EvalResultItem => Boolean(item));

  console.log(`\n========================================`);
  console.log(`Evaluation finished in ${totalTimeSec}s.`);
  console.log(`Total records: ${finalResults.length}/${totalAnswers} (${newlyGradedCount} newly graded, ${failedCount} failed).`);
  console.log(`Saved to ${resultsFile}`);
  console.log(`========================================\n`);

  return {
    resultsFile,
    metaFile,
    totalAnswers,
    newlyGradedCount,
    failedCount,
    results: finalResults,
  };
}
