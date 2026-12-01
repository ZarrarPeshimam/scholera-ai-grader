# AI Grader Evaluation Report

## 1. Objective & Initial Setup

Evaluate Scholera's existing AI grader for short-answer questions in an introductory Data Structures course to measure agreement with professor-assigned scores, identify failure modes, and decide whether to enable it.

Before running the baseline, the starter code required some setup and troubleshooting:

- `npm test` initially failed because a host environment variable (`MODEL="7430"`) interfered with model initialization. Mocked the model dependency in `tests/grader.test.ts` so the unit test runs independently of host environment variables and API configuration. `npm test` (1/1) and `npm run typecheck` subsequently passed.
- The originally configured model (`gemini-2.5-flash-lite`) returned HTTP 404 because it was unavailable to the API account. Used `google:gemini-3.5-flash-lite` instead. An individual `npm run grade` smoke test successfully returned `2/4` for a sample Q1 answer.
- Initial `npm run eval` attempts encountered HTTP 429 (`RESOURCE_EXHAUSTED`) errors because the original evaluation runner sent requests without pacing and saved results only after the entire evaluation completed.

To make baseline evaluation reliable, updated `src/eval.ts` with:
- 5-second request pacing.
- Retry and exponential backoff for rate-limit errors.
- Incremental saving to `results/latest.json` after each completed answer.
- Resume support with model provenance checks using `results/.eval_meta.json`.
- Per-answer latency tracking.

These changes improve evaluation reliability and reproducibility; they do not change the grader's scoring behaviour or accuracy.

**Original grader preservation:** `src/grader.ts` (grading prompt, score extraction, scoring logic and function signature), `src/model.ts` (restored to its original implementation), and all `data/*` files were left unchanged.

## 2. Baseline Evaluation

- Evaluated all **60 student answers** across 3 questions using the original grader.
- **Model:** `google:gemini-3.5-flash-lite`.
- **Exact agreement:** 31/60 (51.7%).
- **Within-one-mark agreement:** 54/60 (90%).
- **Mean Absolute Error (MAE):** 0.65 marks.
- **Total evaluation time:** 365 seconds (~6.1 minutes).

### Agreement by question

| Question | Exact agreement |
|---|---:|
| Q1 | 35% |
| Q2 | 60% |
| Q3 | 60% |
| Overall | 51.7% |

Q1 had the lowest exact agreement and requires further investigation.

## 3. Current Findings & Next Steps

The baseline achieves 51.7% exact agreement, with 90% of predictions within one mark of the professor's score. Notable disagreements requiring investigation include:

- `a04`: AI 4, professor 2.
- `a08`: AI 4, professor 1.
- `a11`: AI 0, professor 4.
- `a16`: AI 4, professor 2.
- `a21`: AI 1, professor 4.

**Pending work:**
1. Inspect disagreements against the actual student answers and `data/rubric.md`, and categorize failure patterns.
2. Improve `src/grader.ts` based on observed failure patterns.
3. Evaluate the improved grader on held-out answers and compare before/after results.
4. Measure per-grade latency and API cost.
5. Make a final recommendation on whether Scholera should enable the AI grader.

## 4. Preliminary Decision

No final enablement recommendation is made at this stage. The original grader has not yet been modified to address grading accuracy. Further error analysis and evaluation of improvements are required before deciding whether it is suitable for deployment.