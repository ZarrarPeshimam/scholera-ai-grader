import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Question, StudentAnswer } from "../src/data";
import {
  DEFAULT_EVAL_RESULTS_DIR,
  loadExistingResults,
  resolveEvalPaths,
  runEvaluation,
} from "../src/eval-lib";
import { MalformedGradeOutputError } from "../src/grader";

const sampleQuestions: Question[] = [
  {
    id: "q1",
    text: "Why is looking up a key in a hash table usually fast, and when does it get slow?",
    rubricSummary: "Hashing and collisions",
  },
];

const sampleAnswers: StudentAnswer[] = [
  {
    id: "a1",
    questionId: "q1",
    answer: "Hash function maps key to slot; collisions cause O(n) worst case.",
    professorScore: 4,
  },
];

describe("evaluation output protection and error handling", () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), "scholera-eval-test-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("defaults EVAL_RESULTS_DIR to a separate directory away from protected results/latest.json", () => {
    const paths = resolveEvalPaths({});
    expect(paths.resultsDir).toBe(DEFAULT_EVAL_RESULTS_DIR);
    expect(path.resolve(paths.resultsFile)).not.toBe(path.resolve("results/latest.json"));
  });

  it("refuses to write to the protected baseline results/latest.json when EVAL_RESULTS_DIR=results", () => {
    expect(() => resolveEvalPaths({ EVAL_RESULTS_DIR: "results" })).toThrow(/protected baseline/i);
  });

  it("refuses to overwrite or reuse existing results with mismatched or missing metadata unless FORCE_FRESH=true", () => {
    const dir = makeTempDir();
    const resultsFile = path.join(dir, "latest.json");
    const metaFile = path.join(dir, ".eval_meta.json");

    writeFileSync(resultsFile, JSON.stringify([{ id: "a1", professorScore: 4, aiScore: 3, raw: "old" }]));

    // Missing metadata
    expect(() => loadExistingResults(resultsFile, metaFile, "google:gemini-2.5-flash-lite", false)).toThrow(
      /no provenance metadata/i,
    );

    // Mismatched model metadata
    writeFileSync(metaFile, JSON.stringify({ model: "openai:gpt-4o-mini", startedAt: "2026-01-01T00:00:00Z" }));
    expect(() => loadExistingResults(resultsFile, metaFile, "google:gemini-2.5-flash-lite", false)).toThrow(
      /Refusing to overwrite or reuse mismatched results/i,
    );

    // FORCE_FRESH=true allows starting fresh
    const freshMap = loadExistingResults(resultsFile, metaFile, "google:gemini-2.5-flash-lite", true);
    expect(freshMap.size).toBe(0);
  });

  it("retries 429 rate-limit errors with backoff and completes grading", async () => {
    const dir = makeTempDir();
    const sleepFn = vi.fn(async () => {});
    const gradeFn = vi
      .fn()
      .mockRejectedValueOnce(new Error("429 RESOURCE_EXHAUSTED: Please retry in 2.5s"))
      .mockResolvedValueOnce({ score: 4, raw: '{"score": 4, "rationale": "Complete"}' });

    const summary = await runEvaluation({
      gradeFn,
      sleepFn,
      questions: sampleQuestions,
      answers: sampleAnswers,
      env: {
        EVAL_RESULTS_DIR: dir,
        EVAL_DELAY_MS: "0",
        MODEL: "google:gemini-2.5-flash-lite",
      },
    });

    expect(sleepFn).toHaveBeenCalledWith(2500);
    expect(gradeFn).toHaveBeenCalledTimes(2);
    expect(summary.newlyGradedCount).toBe(1);
    expect(summary.failedCount).toBe(0);
    expect(summary.results[0].aiScore).toBe(4);
    expect(existsSync(path.join(dir, "latest.json"))).toBe(true);
    expect(existsSync(path.join(dir, ".eval_meta.json"))).toBe(true);
  });

  it("records MalformedGradeOutputError distinctly without treating it as a completed grade", async () => {
    const dir = makeTempDir();
    const sleepFn = vi.fn(async () => {});
    const gradeFn = vi.fn().mockRejectedValue(new MalformedGradeOutputError("Invalid JSON", "4/5"));

    const summary = await runEvaluation({
      gradeFn,
      sleepFn,
      questions: sampleQuestions,
      answers: sampleAnswers,
      env: {
        EVAL_RESULTS_DIR: dir,
        EVAL_DELAY_MS: "0",
        MODEL: "google:gemini-2.5-flash-lite",
      },
    });

    expect(gradeFn).toHaveBeenCalledTimes(1);
    expect(sleepFn).not.toHaveBeenCalled();
    expect(summary.newlyGradedCount).toBe(0);
    expect(summary.failedCount).toBe(1);
    expect(summary.results[0]).toMatchObject({
      id: "a1",
      aiScore: null,
      errorType: "malformed_output",
      raw: "4/5",
    });

    const saved = JSON.parse(readFileSync(path.join(dir, "latest.json"), "utf8"));
    expect(saved[0].errorType).toBe("malformed_output");
    expect(saved[0].aiScore).toBeNull();
  });

  it("records persistent API errors with errorType api_error after max attempts", async () => {
    const dir = makeTempDir();
    const sleepFn = vi.fn(async () => {});
    const gradeFn = vi.fn().mockRejectedValue(new Error("503 Service Unavailable"));

    const summary = await runEvaluation({
      gradeFn,
      sleepFn,
      questions: sampleQuestions,
      answers: sampleAnswers,
      env: {
        EVAL_RESULTS_DIR: dir,
        EVAL_DELAY_MS: "0",
        MODEL: "google:gemini-2.5-flash-lite",
      },
    });

    expect(gradeFn).toHaveBeenCalledTimes(5);
    expect(summary.newlyGradedCount).toBe(0);
    expect(summary.failedCount).toBe(1);
    expect(summary.results[0]).toMatchObject({
      id: "a1",
      aiScore: null,
      errorType: "api_error",
    });
    expect(summary.results[0].raw).toContain("ERROR: 503 Service Unavailable");
  });
});
