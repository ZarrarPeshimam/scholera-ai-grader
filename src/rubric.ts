import { readFileSync } from "node:fs";

export type ScoreLevel = 0 | 1 | 2 | 3 | 4;

export type QuestionRubric = {
  questionId: string;
  title: string;
  levels: Record<ScoreLevel, string>;
};

const REQUIRED_LEVELS: readonly ScoreLevel[] = [0, 1, 2, 3, 4];

/**
 * Parses the canonical markdown rubric (e.g. data/rubric.md) into structured
 * per-question scoring criteria for levels 0-4.
 */
export function parseRubricMarkdown(markdown: string, sourceLabel = "data/rubric.md"): Map<string, QuestionRubric> {
  const rubrics = new Map<string, QuestionRubric>();
  const lines = markdown.split(/\r?\n/);

  let currentId: string | null = null;
  let currentTitle = "";
  let currentLevels: Partial<Record<ScoreLevel, string>> = {};
  let activeLevel: ScoreLevel | null = null;

  const finalizeCurrent = () => {
    if (!currentId) return;

    const missing = REQUIRED_LEVELS.filter((lvl) => !currentLevels[lvl] || currentLevels[lvl]!.trim() === "");
    if (missing.length > 0) {
      throw new Error(
        `Invalid rubric configuration in "${sourceLabel}" for question "${currentId}": missing score level(s) ${missing.join(", ")}.`,
      );
    }

    rubrics.set(currentId, {
      questionId: currentId,
      title: currentTitle,
      levels: currentLevels as Record<ScoreLevel, string>,
    });
  };

  for (const line of lines) {
    const headingMatch = line.match(/^##\s+(q\d+)\b[.:]?\s*(.*)$/i);
    if (headingMatch) {
      finalizeCurrent();
      currentId = headingMatch[1].toLowerCase();
      currentTitle = headingMatch[2].trim();
      currentLevels = {};
      activeLevel = null;
      if (rubrics.has(currentId)) {
        throw new Error(`Duplicate question section "${currentId}" in rubric "${sourceLabel}".`);
      }
      continue;
    }

    if (!currentId) continue;

    const levelMatch = line.match(/^-\s+\*\*([0-4]):\*\*\s*(.+)$/);
    if (levelMatch) {
      const levelNum = Number(levelMatch[1]) as ScoreLevel;
      if (currentLevels[levelNum] !== undefined) {
        throw new Error(
          `Duplicate score level ${levelNum} for question "${currentId}" in rubric "${sourceLabel}".`,
        );
      }
      currentLevels[levelNum] = levelMatch[2].trim();
      activeLevel = levelNum;
      continue;
    }

    const trimmed = line.trim();
    if (activeLevel !== null && trimmed !== "" && !trimmed.startsWith("#")) {
      currentLevels[activeLevel] = `${currentLevels[activeLevel]} ${trimmed}`;
    } else if (trimmed === "") {
      activeLevel = null;
    }
  }

  finalizeCurrent();

  if (rubrics.size === 0) {
    throw new Error(`No question rubrics found in "${sourceLabel}".`);
  }

  return rubrics;
}

const rubricCache = new Map<string, Map<string, QuestionRubric>>();

/**
 * Loads and caches the parsed rubric map from disk.
 */
export function loadRubrics(rubricPath = "data/rubric.md"): Map<string, QuestionRubric> {
  const cached = rubricCache.get(rubricPath);
  if (cached) return cached;

  let content: string;
  try {
    content = readFileSync(rubricPath, "utf8");
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to load canonical rubric from "${rubricPath}": ${msg}`);
  }

  const parsed = parseRubricMarkdown(content, rubricPath);
  rubricCache.set(rubricPath, parsed);
  return parsed;
}

/**
 * Clears the in-memory rubric cache (useful in tests).
 */
export function clearRubricCache(): void {
  rubricCache.clear();
}

/**
 * Looks up the rubric for a given question ID, throwing a clear configuration
 * error if the question ID is unknown.
 */
export function getQuestionRubric(questionId: string, rubricPath = "data/rubric.md"): QuestionRubric {
  const normalizedId = questionId.trim().toLowerCase();
  if (!normalizedId) {
    throw new Error(`Invalid question ID: "${questionId}". Question ID must be a non-empty string.`);
  }

  const rubrics = loadRubrics(rubricPath);
  const rubric = rubrics.get(normalizedId);
  if (!rubric) {
    const known = Array.from(rubrics.keys()).sort().join(", ");
    throw new Error(
      `Unknown question ID "${questionId}". No matching rubric found in "${rubricPath}". Known question IDs: ${known}.`,
    );
  }

  return rubric;
}

/**
 * Formats all five score levels (4 down to 0) for inclusion in the grading prompt.
 */
export function formatRubricCriteria(rubric: QuestionRubric): string {
  return ([4, 3, 2, 1, 0] as const)
    .map((level) => `- Score ${level}: ${rubric.levels[level]}`)
    .join("\n");
}
