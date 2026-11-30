/**
 * Growth sparkline: a pure-SVG plot of the rolling burn-rate series.
 *
 * The series and the active cap both feed the Y scale: the cap is never used to
 * clip the data, but including it keeps the compaction threshold (and the 200K
 * tier on the native scale) visible even when the highest sample sits well
 * below the limit. Without the cap the threshold line would fall outside the
 * viewBox and silently disappear.
 *
 * The figure is purely decorative: the accessible name on the `role="img"`
 * element (built from `aria-label`) describes the trend, the number of steps
 * and the latest total, so screen readers never depend on the SVG geometry.
 * Every node is created with `createElement` / `createElementNS` and attributes
 * are set programmatically — no markup strings anywhere.
 */

import type { ContextTallyPayload, Language } from "../../shared/types.ts";
import {
  computeSparklinePoints,
  formatDeltaTokens,
  formatTokens,
  scaleLimit,
  sparklineThresholdY,
  t,
} from "../i18n.ts";
import type { ScaleMode } from "./ContextHeader.ts";
import { clear, el, setHidden, setText } from "./dom.ts";

/** SVG namespace; SVG nodes are never created with `createElement`. */
const SVG_NS = "http://www.w3.org/2000/svg";

const VIEW_WIDTH = 240;
const VIEW_HEIGHT = 56;
/** Token tier Antigravity starts charging long-context rates for. */
const TIER_200K = 200_000;
/** Horizontal padding of the polyline inside the viewBox. */
const PAD_X = 4;

type SvgAttrs = Record<string, string | number>;

/** Creates one SVG element with attributes (never markup strings). */
function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: SvgAttrs,
): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attrs)) {
    node.setAttribute(name, String(value));
  }
  return node;
}

export type SparklineCard = {
  element: HTMLElement;
  update(payload: ContextTallyPayload, locale: Language, scale: ScaleMode): void;
};

export function createSparklineCard(): SparklineCard {
  const title = el("h3", { className: "tally-sparkline__title" });
  const range = el("span", { className: "tally-sparkline__range" });
  setHidden(range, true);
  const top = el("div", { className: "tally-sparkline__top", children: [title, range] });

  const svg = svgEl("svg", {
    class: "tally-sparkline__svg",
    viewBox: `0 0 ${VIEW_WIDTH} ${VIEW_HEIGHT}`,
    preserveAspectRatio: "none",
    role: "img",
  });

  const summary = el("p", { className: "tally-sparkline__summary" });
  setHidden(summary, true);

  const element = el("section", {
    className: "tally-card tally-sparkline",
    children: [top, svg, summary],
  });
  setHidden(element, true);

  function update(payload: ContextTallyPayload, locale: Language, scale: ScaleMode): void {
    const burn = payload.burnRate ?? null;
    if (
      burn === null ||
      burn.series.length < 2 ||
      payload.status === "empty" ||
      payload.status === "post_compaction"
    ) {
      setHidden(element, true);
      return;
    }

    setHidden(element, false);
    setText(title, t(locale, "sparkline.title"));

    const capTokens = scaleLimit(payload, scale);
    const geometry = computeSparklinePoints(
      burn.series,
      VIEW_WIDTH,
      VIEW_HEIGHT,
      capTokens,
    );
    if (geometry.points.length < 2) {
      setHidden(element, true);
      return;
    }

    const latestTotal = burn.series[burn.series.length - 1].totalTokens;
    svg.setAttribute(
      "aria-label",
      t(locale, "sparkline.aria", {
        count: burn.series.length,
        tokens: formatTokens(latestTotal),
      }),
    );

    clear(svg);

    // Compaction threshold: only meaningful when the limit is actually known.
    const compactionLimit = payload.effectiveLimitTokens;
    if (compactionLimit !== null && compactionLimit > 0) {
      const compY = sparklineThresholdY(compactionLimit, geometry.maxYTokens, VIEW_HEIGHT);
      if (compY !== null) {
        const lineNode = svgEl("line", {
          class: "tally-sparkline__threshold tally-sparkline__threshold--compaction",
          x1: PAD_X,
          x2: VIEW_WIDTH - PAD_X,
          y1: compY.toFixed(1),
          y2: compY.toFixed(1),
        });
        const lineTitle = svgEl("title", {});
        setText(lineTitle, t(locale, "sparkline.compactionLine"));
        lineNode.append(lineTitle);
        svg.append(lineNode);
      }
    }

    // 200K tier: only on the native scale, and only when the cap is past it.
    const showTier = scale === "native" && capTokens !== null && capTokens > TIER_200K;
    if (showTier) {
      const tierY = sparklineThresholdY(TIER_200K, geometry.maxYTokens, VIEW_HEIGHT);
      if (tierY !== null) {
        const lineNode = svgEl("line", {
          class: "tally-sparkline__threshold tally-sparkline__threshold--tier",
          x1: PAD_X,
          x2: VIEW_WIDTH - PAD_X,
          y1: tierY.toFixed(1),
          y2: tierY.toFixed(1),
        });
        const lineTitle = svgEl("title", {});
        setText(lineTitle, t(locale, "sparkline.tierLine"));
        lineNode.append(lineTitle);
        svg.append(lineNode);
      }
    }

    const milestones = new Set<number>();
    if (showTier) milestones.add(TIER_200K);
    if (compactionLimit !== null && compactionLimit > 0) milestones.add(compactionLimit);
    if (capTokens !== null && capTokens > 0) milestones.add(capTokens);
    const rangeLabel = [...milestones]
      .sort((left, right) => left - right)
      .map((tokens) => formatTokens(tokens))
      .join(" · ");
    setHidden(range, rangeLabel.length === 0);
    setText(range, rangeLabel);

    svg.append(
      svgEl("polygon", {
        class: "tally-sparkline__area",
        points: geometry.areaPolygon,
      }),
    );
    svg.append(
      svgEl("polyline", {
        class: "tally-sparkline__line",
        points: geometry.polyline,
      }),
    );

    for (const point of geometry.points) {
      if (!point.isSpike) continue;
      const circle = svgEl("circle", {
        class: "tally-sparkline__spike",
        cx: point.x.toFixed(1),
        cy: point.y.toFixed(1),
        r: "2.5",
      });
      const spikeTitle = svgEl("title", {});
      setText(
        spikeTitle,
        t(locale, "sparkline.spikeHint", {
          index: point.stepIndex,
          delta: formatDeltaTokens(point.deltaTokens),
        }),
      );
      circle.append(spikeTitle);
      svg.append(circle);
    }

    const parts: string[] = [];
    if (burn.tokensPerAgentStep !== null) {
      parts.push(
        t(locale, "sparkline.perStep", { tokens: formatTokens(burn.tokensPerAgentStep) }),
      );
    }
    if (burn.tokensPerUserTurn !== null) {
      parts.push(
        t(locale, "sparkline.perTurn", { tokens: formatTokens(burn.tokensPerUserTurn) }),
      );
    }
    if (burn.estAgentStepsLeft !== null) {
      parts.push(t(locale, "sparkline.stepsLeft", { count: burn.estAgentStepsLeft }));
    } else if (burn.estUserTurnsLeft !== null) {
      parts.push(t(locale, "sparkline.turnsLeft", { count: burn.estUserTurnsLeft }));
    }
    setHidden(summary, parts.length === 0);
    setText(summary, parts.join(" · "));
  }

  return { element, update };
}
