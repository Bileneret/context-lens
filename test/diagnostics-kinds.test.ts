/**
 * Regression test for the Timeline tab → diagnostics kind mapping.
 *
 * The server enum has `trace` and `autopsy`; sending `kind: "timeline"` makes
 * the host reject the call, which surfaced as "could not read the timeline".
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { diagnosticsKindForTimelineTab } from "../src/shared/diagnostics.ts";

describe("diagnosticsKindForTimelineTab", () => {
  it("maps the timeline tab to the trace payload kind", () => {
    assert.equal(diagnosticsKindForTimelineTab("timeline"), "trace");
  });

  it("keeps the autopsy tab as autopsy", () => {
    assert.equal(diagnosticsKindForTimelineTab("autopsy"), "autopsy");
  });
});
