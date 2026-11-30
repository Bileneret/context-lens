import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { appendHostCapabilities, hostCapabilityKeys } from "../src/ui/capabilities.ts";
import { provenanceTooltip } from "../src/ui/i18n.ts";
import type { Provenance } from "../src/shared/types.ts";

const PROVENANCE: Provenance = {
  source: "db_groups",
  basis: "inferred",
  coverage: { n: 7, total: 8 },
  asOf: "2026-12-01T10:20:30.000Z",
};

describe("provenanceTooltip", () => {
  it("names the source, basis, coverage and time in both locales", () => {
    assert.equal(
      provenanceTooltip("en", PROVENANCE),
      "DB groups · inferred · 7/8 groups · 2026-12-01 10:20",
    );
    assert.equal(
      provenanceTooltip("ru", PROVENANCE),
      "Группы БД · выведено · 7/8 групп · 2026-12-01 10:20",
    );
  });

  it("omits coverage when it is unavailable", () => {
    const noCoverage: Provenance = { ...PROVENANCE, coverage: null, source: "transcript" };
    assert.equal(
      provenanceTooltip("en", noCoverage),
      "Transcript · inferred · 2026-12-01 10:20",
    );
  });

  it("falls back to English for an unknown locale", () => {
    assert.equal(
      provenanceTooltip("de", { ...PROVENANCE, basis: "exact" }),
      "DB groups · exact · 7/8 groups · 2026-12-01 10:20",
    );
  });
});

describe("host capabilities for the diagnostic dump", () => {
  it("returns sorted key names and never values", () => {
    const keys = hostCapabilityKeys({ serverTools: () => 1, message: true, openLinks: 0 });
    assert.deepEqual(keys, ["message", "openLinks", "serverTools"]);
  });

  it("distinguishes unavailable from an empty object", () => {
    assert.equal(hostCapabilityKeys(null), null);
    assert.equal(hostCapabilityKeys(undefined), null);
    assert.deepEqual(hostCapabilityKeys({}), []);
  });

  it("appends one explicit line to the dump", () => {
    const base = "### Context Tally diagnostic info\n- Plugin: 0.5.0";
    assert.equal(
      appendHostCapabilities(base, ["message", "serverTools"]),
      `${base}\n- Host capabilities: message, serverTools`,
    );
    assert.equal(
      appendHostCapabilities(base, []),
      `${base}\n- Host capabilities: none`,
    );
    assert.equal(
      appendHostCapabilities(base, null),
      `${base}\n- Host capabilities: unavailable`,
    );
  });
});
