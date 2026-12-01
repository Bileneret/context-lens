/**
 * Skill tax (F-0.6.0.4): what skills and rules cost the prompt.
 *
 * Two numbers are kept apart:
 *
 * - **exact** — the `skills` child of the newest generation's token group, as
 *   the database measured it;
 * - **estimate** — the skill index (names + descriptions), the body bytes the
 *   model actually read, and the rule files, all from `chars / 4`.
 *
 * `tax.estimateTokens` is the sum of the estimated parts and is always labelled
 * `heuristic`: the database's child row counts the index only, so adding the
 * two would mix an exact and an estimated quantity.
 */

import type { SkillTaxPayload } from "../shared/types.ts";
import { SCHEMA_VERSION } from "../shared/types.ts";
import { safeFileUri } from "./analyzers/format.ts";
import type { ConfigScanResult } from "./config_reader.ts";
import type { DbConversationSnapshot } from "./db_reader.ts";
import { TOKEN_GROUP } from "./db_reader.ts";
import type { TranscriptAnalysis } from "./transcript.ts";
import { estimateTokensFromChars } from "./tokens.ts";

/** A plugin `SKILL.md` above this size is reported as "large". */
export const PLUGIN_SKILL_LARGE_BYTES = 16_384;

/** Inputs of {@link buildSkillTax}. */
export type SkillTaxInput = {
  analysis: TranscriptAnalysis;
  /** Newest generation snapshot, or `null` without a database. */
  db: DbConversationSnapshot | null;
  config: ConfigScanResult;
  generatedAt?: string;
};

/** `true` for a rule file row of the meta-file list. */
function isRuleFile(label: string): boolean {
  return (
    label.startsWith("rules/") ||
    label.startsWith(".agent/rules/") ||
    label.includes("/rules/")
  );
}

/**
 * Sum of the two places the database counts skills: the `skills` child of the
 * system-prompt group and the standalone `SKILLS` group.
 */
function exactSkillsTokens(db: DbConversationSnapshot | null): number {
  if (db === null) return 0;
  let total = 0;
  for (const group of db.groups) {
    if (group.type === TOKEN_GROUP.SKILLS && group.tokens > 0) {
      total += group.tokens;
    }
    if (group.type === TOKEN_GROUP.SYSTEM_PROMPT) {
      for (const child of group.children) {
        if (child.name.toLowerCase() === "skills" && child.tokens > 0) {
          total += child.tokens;
        }
      }
    }
  }
  return total;
}

/** Builds the skill-tax payload. */
export function buildSkillTax(input: SkillTaxInput): SkillTaxPayload {
  const exactTokens = exactSkillsTokens(input.db);

  const bodyReadTokens = estimateTokensFromChars(input.analysis.skillReadChars);
  const index = {
    skills: input.config.skillCount,
    indexTokens: input.config.skillIndexTokens,
    bodyReadTokens,
  };

  const rules = input.config.metaFiles
    .filter((file) => isRuleFile(file.label))
    .map((file) => ({
      label: file.label,
      // `bytes` is the real UTF-8 size; `chars` is the fallback for old scans.
      bytes: file.bytes ?? file.chars,
      tokens: file.tokens,
    }));

  const largePluginSkills = input.config.skills
    .filter(
      (skill) =>
        skill.source !== "builtin" &&
        skill.source !== "global" &&
        (skill.bytes ?? 0) > PLUGIN_SKILL_LARGE_BYTES,
    )
    .map((skill) => ({
      name: skill.name,
      bytes: skill.bytes ?? 0,
      ...(safeFileUri(skill.path) === undefined
        ? {}
        : { fileUri: safeFileUri(skill.path) as string }),
    }));

  const estimateTokens = Math.round(
    index.indexTokens +
      index.bodyReadTokens +
      rules.reduce((sum, rule) => sum + rule.tokens, 0),
  );

  return {
    schemaVersion: SCHEMA_VERSION,
    kind: "skill_tax",
    exact:
      exactTokens > 0
        ? { skillsTokens: exactTokens, source: "db_child" }
        : null,
    index,
    rules,
    largePluginSkills,
    tax: { estimateTokens, confidence: "heuristic" },
    generatedAt: input.generatedAt ?? new Date().toISOString(),
  };
}
