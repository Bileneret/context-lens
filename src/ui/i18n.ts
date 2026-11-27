/**
 * Localised strings plus the pure formatting helpers shared by every view
 * component.
 *
 * The module is deliberately DOM-free: `test/ui.test.ts` imports it directly
 * under Node, so nothing here may touch `document`, `window` or the host.
 *
 * Compact numbers (`12.3K`, `1.05M`) keep a `.` decimal separator in both
 * locales: they are units, not prose, and stable output keeps snapshots,
 * clipboard text and tests predictable.
 */

import type {
  BreakdownCategory,
  BreakdownSource,
  ContextLensPayload,
  ContextLensStatus,
  EffectiveLimitSource,
  Language,
  TopHeavyStepKind,
} from "../shared/types.ts";

/** Placeholder used wherever a value is genuinely unavailable. */
export const DASH = "—";

/** English is the source of truth for the key set. */
export const EN_MESSAGES = {
  "status.connecting": "Connecting…",
  "status.connected": "Live",
  "status.disconnected": "Not connected",
  "status.waiting": "Waiting for context data…",
  "status.error": "The host reported an error while running the tool.",
  "status.noData": "The tool returned no context data.",
  "status.schemaMismatch": "Unsupported payload schema ({actual}, expected {expected}). Update the plugin.",
  "status.paused": "Paused",
  "status.polling": "Refreshing every {seconds}s",
  "status.updated": "Updated {time}",

  "state.empty.title": "Empty chat",
  "state.empty.body": "Send a message to start measuring the context window.",
  "state.postCompaction.title": "Post-compaction",
  "state.postCompaction.body": "Updates on the next turn.",
  "state.noTokens.title": "No token data",
  "state.noTokens.body": "Legacy log format without token counters.",
  "state.partial.title": "Partial data",
  "state.partial.body": "Log exceeds 4 MiB without a checkpoint; cache metrics come from the recent tail.",
  "state.unknownLimit.title": "Window limit unknown",
  "state.unknownLimit.body": "Set an override in Settings to see a percentage.",

  "accuracy.exact": "Exact (DB)",
  "accuracy.estimated": "Estimated",
  "accuracy.partial": "Partial",
  "accuracy.legacy": "Legacy Gen 1",
  "accuracy.postCompaction": "Post-compaction",
  "accuracy.empty": "Empty 0%",
  "accuracy.none": "No breakdown",

  "source.conversation_override": "Override",
  "source.db_request_budget": "DB budget",
  "source.db_checkpointer": "DB checkpointer",
  "source.model_override": "Model override",
  "source.builtin": "Built-in",
  "source.unknown": "Unknown",

  "header.model": "Model",
  "header.nativeWindow": "Native window",
  "header.output": "Last turn output",
  "header.scale": "Scale",
  "header.scale.compaction": "Compaction",
  "header.scale.native": "Native window",
  "header.remaining": "{tokens} left before compaction",
  "header.noLimit": "Limit unknown",
  "header.exactTokens": "{tokens} tokens",

  "bar.viewLabel": "Breakdown view",
  "bar.view.bar": "Bar",
  "bar.view.grid": "Grid",
  "bar.aria": "Context window usage: {percent}% of {limit}",
  "bar.empty": "No breakdown available",
  "bar.compactionMark": "Compaction threshold",
  "bar.tierMark": "200K tier",
  "bar.free": "Free space",

  "category.messages": "Messages",
  "category.mcp_tools": "MCP tools",
  "category.skills": "Skills",
  "category.meta_context": "Meta context",
  "category.system_base": "System base",
  "category.exact": "Exact",
  "category.estimated": "Est.",

  "heavy.title": "Top-5 heaviest steps",
  "heavy.step": "step {index}",
  "kind.user": "User",
  "kind.assistant": "Assistant",
  "kind.tool_call": "Tool call",
  "kind.tool_result": "Tool result",
  "kind.checkpoint": "Checkpoint",

  "cache.title": "Cache",
  "cache.lastTurn": "Last turn cache hit",
  "cache.activeWindow": "Active window average",
  "cache.noData": "No cache data yet",

  "compaction.title": "Compaction",
  "compaction.count": "Compactions: {count}",
  "compaction.lastSaved": "Last: {before} → {after}",
  "compaction.totalSaved": "Total saved: {tokens}",

  "controls.conversation": "Conversation",
  "controls.autoLatest": "Auto (latest)",
  "controls.subagent": "[subagent]",
  "controls.pin": "Pin",
  "controls.unpin": "Unpin",
  "controls.refresh": "Refresh",
  "controls.pause": "Pause",
  "controls.resume": "Resume",
  "controls.copy": "Copy /context",
  "controls.copyDone": "Copied to clipboard",
  "controls.copyFailed": "Clipboard blocked — the report is selected instead",
  "controls.attach": "Attach context summary",
  "controls.attached": "Attached to next message",
  "controls.attachFailed": "Could not attach the summary",
  "controls.settings": "Settings",
  "controls.language": "Language",
  "controls.surfaces": "Surfaces",
  "controls.surface.auxPane": "Side pane",
  "controls.surface.global": "Global tab",
  "controls.surface.inline": "Inline card on request (costs tokens)",
  "controls.restartRequired": "Restart the MCP server (and start a new chat for the inline card; ask the agent to show context to render it) to apply surface changes.",
  "controls.conversationLimit": "Limit for this chat",
  "controls.modelLimit": "Limit for this model",
  "controls.apply": "Apply",
  "controls.clear": "Clear",
  "controls.eagerServers": "Eager MCP servers",
  "controls.eagerHint": "Comma-separated names whose full schemas count toward the prompt",
  "controls.saved": "Saved",
  "controls.invalidLimit": "Enter a positive number of tokens",

  "summary.title": "Context Lens",
  "summary.state": "State",
  "summary.model": "Model",
  "summary.context": "Context",
  "summary.remaining": "{tokens} left before compaction",
  "summary.nativeWindow": "Native window",
  "summary.limitSource": "limit from {source}",
  "summary.categories": "Categories",
  "summary.noCategories": "No category breakdown",
  "summary.cache": "Cache",
  "summary.cacheLastTurn": "last turn {percent}",
  "summary.cacheWindow": "window avg {percent}",
  "summary.heavy": "Heaviest steps",
  "summary.emptyState": "Empty chat (0%)",
  "summary.noTokensState": "No token data (legacy log format)",
  "summary.postCompactionState": "Post-compaction, updates on the next turn",
  "summary.partialState": "Partial data (long log without a checkpoint)",
  "summary.exactSuffix": "exact",
  "summary.estimatedSuffix": "est.",

  "time.justNow": "just now",
  "time.minutesAgo": "{count} min ago",
  "time.hoursAgo": "{count} h ago",
  "time.daysAgo": "{count} d ago",
} as const;

/** Every translatable key. */
export type MessageKey = keyof typeof EN_MESSAGES;

/**
 * Russian dictionary.
 *
 * Typed as `Record<MessageKey, string>` so a forgotten translation is a
 * compile-time error rather than an English leak in the UI.
 */
export const RU_MESSAGES: Record<MessageKey, string> = {
  "status.connecting": "Подключение…",
  "status.connected": "Активно",
  "status.disconnected": "Нет подключения",
  "status.waiting": "Ожидание данных о контексте…",
  "status.error": "Хост сообщил об ошибке при выполнении инструмента.",
  "status.noData": "Инструмент не вернул данные о контексте.",
  "status.schemaMismatch": "Неподдерживаемая схема данных ({actual}, ожидается {expected}). Обновите плагин.",
  "status.paused": "Пауза",
  "status.polling": "Обновление каждые {seconds} с",
  "status.updated": "Обновлено {time}",

  "state.empty.title": "Пустой чат",
  "state.empty.body": "Отправьте сообщение, чтобы начать измерять контекстное окно.",
  "state.postCompaction.title": "После компакции",
  "state.postCompaction.body": "Обновится на следующем ходе.",
  "state.noTokens.title": "Нет данных о токенах",
  "state.noTokens.body": "Устаревший формат лога без счётчиков токенов.",
  "state.partial.title": "Частичные данные",
  "state.partial.body": "Лог больше 4 МиБ без контрольной точки; метрики кэша взяты из свежего хвоста.",
  "state.unknownLimit.title": "Лимит окна неизвестен",
  "state.unknownLimit.body": "Задайте лимит в настройках, чтобы увидеть процент.",

  "accuracy.exact": "Точно (БД)",
  "accuracy.estimated": "Оценка",
  "accuracy.partial": "Частичные",
  "accuracy.legacy": "Gen 1 (устаревший)",
  "accuracy.postCompaction": "После компакции",
  "accuracy.empty": "Пусто 0%",
  "accuracy.none": "Нет разбивки",

  "source.conversation_override": "Переопределение",
  "source.db_request_budget": "Бюджет из БД",
  "source.db_checkpointer": "Из БД (checkpointer)",
  "source.model_override": "Переопределение модели",
  "source.builtin": "Встроенный",
  "source.unknown": "Неизвестно",

  "header.model": "Модель",
  "header.nativeWindow": "Нативное окно",
  "header.output": "Последний вывод",
  "header.scale": "Шкала",
  "header.scale.compaction": "До компакции",
  "header.scale.native": "Нативное окно",
  "header.remaining": "{tokens} до компакции",
  "header.noLimit": "Лимит неизвестен",
  "header.exactTokens": "{tokens} токенов",

  "bar.viewLabel": "Вид разбивки",
  "bar.view.bar": "Полоса",
  "bar.view.grid": "Сетка",
  "bar.aria": "Заполнение контекстного окна: {percent}% из {limit}",
  "bar.empty": "Разбивка недоступна",
  "bar.compactionMark": "Порог компакции",
  "bar.tierMark": "Тир 200K",
  "bar.free": "Свободно",

  "category.messages": "Сообщения",
  "category.mcp_tools": "Инструменты MCP",
  "category.skills": "Навыки",
  "category.meta_context": "Метаконтекст",
  "category.system_base": "Системная база",
  "category.exact": "Точно",
  "category.estimated": "Оценка",

  "heavy.title": "Топ-5 тяжёлых шагов",
  "heavy.step": "шаг {index}",
  "kind.user": "Пользователь",
  "kind.assistant": "Ассистент",
  "kind.tool_call": "Вызов инструмента",
  "kind.tool_result": "Результат инструмента",
  "kind.checkpoint": "Контрольная точка",

  "cache.title": "Кэш",
  "cache.lastTurn": "Кэш последнего хода",
  "cache.activeWindow": "Среднее по активному окну",
  "cache.noData": "Данных о кэше пока нет",

  "compaction.title": "Компакция",
  "compaction.count": "Компакций: {count}",
  "compaction.lastSaved": "Последняя: {before} → {after}",
  "compaction.totalSaved": "Всего сэкономлено: {tokens}",

  "controls.conversation": "Диалог",
  "controls.autoLatest": "Авто (последний)",
  "controls.subagent": "[сабагент]",
  "controls.pin": "Закрепить",
  "controls.unpin": "Открепить",
  "controls.refresh": "Обновить",
  "controls.pause": "Пауза",
  "controls.resume": "Продолжить",
  "controls.copy": "Копировать /context",
  "controls.copyDone": "Скопировано в буфер",
  "controls.copyFailed": "Буфер недоступен — отчёт выделен вместо копирования",
  "controls.attach": "Прикрепить сводку контекста",
  "controls.attached": "Прикреплено к следующему сообщению",
  "controls.attachFailed": "Не удалось прикрепить сводку",
  "controls.settings": "Настройки",
  "controls.language": "Язык",
  "controls.surfaces": "Поверхности",
  "controls.surface.auxPane": "Боковая панель",
  "controls.surface.global": "Вкладка",
  "controls.surface.inline": "Встроенная карточка по запросу (тратит токены)",
  "controls.restartRequired": "Перезапустите MCP-сервер (и начните новый чат для встроенной карточки; попросите агента показать контекст для вывода) для применения изменений.",
  "controls.conversationLimit": "Лимит для этого чата",
  "controls.modelLimit": "Лимит для этой модели",
  "controls.apply": "Применить",
  "controls.clear": "Сбросить",
  "controls.eagerServers": "Eager MCP-серверы",
  "controls.eagerHint": "Имена через запятую, чьи полные схемы учитываются в промпте",
  "controls.saved": "Сохранено",
  "controls.invalidLimit": "Введите положительное число токенов",

  "summary.title": "Context Lens",
  "summary.state": "Состояние",
  "summary.model": "Модель",
  "summary.context": "Контекст",
  "summary.remaining": "{tokens} до компакции",
  "summary.nativeWindow": "Нативное окно",
  "summary.limitSource": "лимит: {source}",
  "summary.categories": "Категории",
  "summary.noCategories": "Разбивки по категориям нет",
  "summary.cache": "Кэш",
  "summary.cacheLastTurn": "последний ход {percent}",
  "summary.cacheWindow": "среднее в окне {percent}",
  "summary.heavy": "Самые тяжёлые шаги",
  "summary.emptyState": "Пустой чат (0%)",
  "summary.noTokensState": "Нет данных о токенах (устаревший формат)",
  "summary.postCompactionState": "После компакции, обновится на следующем ходе",
  "summary.partialState": "Частичные данные (длинный лог без контрольной точки)",
  "summary.exactSuffix": "точно",
  "summary.estimatedSuffix": "оценка",

  "time.justNow": "только что",
  "time.minutesAgo": "{count} мин назад",
  "time.hoursAgo": "{count} ч назад",
  "time.daysAgo": "{count} дн назад",
};

/** Picks the dictionary for a locale; unknown values fall back to English. */
export function messagesFor(locale: Language | string | null | undefined): Record<MessageKey, string> {
  return locale === "ru" ? RU_MESSAGES : EN_MESSAGES;
}

/** Looks up one message, interpolating `{placeholder}` tokens. */
export function t(
  locale: Language | string | null | undefined,
  key: MessageKey,
  params?: Record<string, string | number>,
): string {
  const template = messagesFor(locale)[key];
  if (params === undefined) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) => {
    const value = params[name];
    return value === undefined ? match : String(value);
  });
}

/* -------------------------------------------------------------------------- */
/* Host surface                                                               */
/* -------------------------------------------------------------------------- */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * `true` when the view is rendering the opt-in inline chat card.
 *
 * Two signals are trusted, in order:
 *
 * 1. `payload.surface === "inline"` — set by `show_context_lens_inline`, the
 *    deterministic 100% signal;
 * 2. a finite, positive `hostContext.containerDimensions.maxHeight` — the host
 *    only passes a bounded height for inline frames.
 *
 * `hostContext.displayMode === "inline"` is deliberately **not** a signal:
 * Antigravity sends it on every surface, including the full dashboard.
 */
export function isInlineSurface(
  payload: { surface?: string } | null | undefined,
  hostContext: unknown,
): boolean {
  if (payload?.surface === "inline") return true;
  if (!isPlainObject(hostContext)) return false;

  const dimensions = hostContext.containerDimensions;
  if (!isPlainObject(dimensions)) return false;

  const maxHeight = dimensions.maxHeight;
  return typeof maxHeight === "number" && Number.isFinite(maxHeight) && maxHeight > 0;
}

/* -------------------------------------------------------------------------- */
/* Numbers                                                                    */
/* -------------------------------------------------------------------------- */

function trimFraction(value: string): string {
  return value.includes(".") ? value.replace(/\.?0+$/, "") : value;
}

/** `0` → `0`, `999` → `999`, `12345` → `12.3K`, `1048576` → `1.05M`. */
export function formatTokens(tokens: number | null | undefined): string {
  if (typeof tokens !== "number" || !Number.isFinite(tokens)) return DASH;
  const rounded = Math.round(tokens);
  const magnitude = Math.abs(rounded);
  if (magnitude < 1_000) return String(rounded);
  if (magnitude < 1_000_000) return `${trimFraction((rounded / 1_000).toFixed(1))}K`;
  return `${trimFraction((rounded / 1_000_000).toFixed(2))}M`;
}

/** `0.225` → `22.5%`, `0` → `0%`, `null` → `—`. */
export function formatPercent(
  fraction: number | null | undefined,
  digits = 1,
): string {
  if (typeof fraction !== "number" || !Number.isFinite(fraction)) return DASH;
  const places = Number.isFinite(digits) ? Math.min(3, Math.max(0, Math.floor(digits))) : 1;
  return `${trimFraction((fraction * 100).toFixed(places))}%`;
}

/** Locale-aware relative time for the conversation timestamp. */
export function formatRelativeTime(
  iso: string | null | undefined,
  locale: Language | string | null | undefined,
  nowMs = Date.now(),
): string {
  if (typeof iso !== "string" || iso.length === 0) return DASH;
  const timestamp = Date.parse(iso);
  if (!Number.isFinite(timestamp)) return DASH;

  const deltaMs = Math.max(0, nowMs - timestamp);
  const minutes = Math.floor(deltaMs / 60_000);
  if (minutes < 1) return t(locale, "time.justNow");
  if (minutes < 60) return t(locale, "time.minutesAgo", { count: minutes });

  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t(locale, "time.hoursAgo", { count: hours });

  return t(locale, "time.daysAgo", { count: Math.floor(hours / 24) });
}

/* -------------------------------------------------------------------------- */
/* Labels                                                                     */
/* -------------------------------------------------------------------------- */

/** Category labels are keyed by their payload id. */
export function categoryLabel(
  locale: Language | string | null | undefined,
  id: BreakdownCategory["id"],
): string {
  return t(locale, `category.${id}` as MessageKey);
}

/** Localised label for an effective-limit source. */
export function limitSourceLabel(
  locale: Language | string | null | undefined,
  source: EffectiveLimitSource,
): string {
  return t(locale, `source.${source}` as MessageKey);
}

/** Localised label for a Top-5 step kind. */
export function stepKindLabel(
  locale: Language | string | null | undefined,
  kind: TopHeavyStepKind,
): string {
  return t(locale, `kind.${kind}` as MessageKey);
}

/**
 * Accuracy badge for the current payload.
 *
 * Order matters: the empty/post-compaction states describe the whole snapshot,
 * the source badge only describes the numbers.
 */
export function accuracyBadge(
  locale: Language | string | null | undefined,
  payload: Pick<
    ContextLensPayload,
    "status" | "breakdownSource" | "generation" | "totalPromptTokens"
  >,
): { label: string; tone: "exact" | "estimated" | "muted" } {
  switch (payload.status) {
    case "empty":
      return { label: t(locale, "accuracy.empty"), tone: "muted" };
    case "post_compaction":
      return { label: t(locale, "accuracy.postCompaction"), tone: "muted" };
    case "partial":
      return { label: t(locale, "accuracy.partial"), tone: "estimated" };
    case "no_tokens":
      return { label: t(locale, "accuracy.legacy"), tone: "muted" };
    default:
      break;
  }

  if (payload.breakdownSource === "exact_db") {
    return { label: t(locale, "accuracy.exact"), tone: "exact" };
  }
  if (payload.breakdownSource === "estimated") {
    return {
      label:
        payload.generation === "gen1"
          ? t(locale, "accuracy.legacy")
          : t(locale, "accuracy.estimated"),
      tone: "estimated",
    };
  }
  return { label: t(locale, "accuracy.none"), tone: "muted" };
}

/** Human-readable status used by the header banner and the copied report. */
export function statusHeadline(
  locale: Language | string | null | undefined,
  status: ContextLensStatus,
): string {
  switch (status) {
    case "empty":
      return t(locale, "summary.emptyState");
    case "post_compaction":
      return t(locale, "summary.postCompactionState");
    case "no_tokens":
      return t(locale, "summary.noTokensState");
    case "partial":
      return t(locale, "summary.partialState");
    default:
      return "";
  }
}

/* -------------------------------------------------------------------------- */
/* Clipboard / model-context report                                           */
/* -------------------------------------------------------------------------- */

/** The denominator a scale toggle currently points at. */
export function scaleLimit(
  payload: Pick<ContextLensPayload, "effectiveLimitTokens" | "nativeWindowTokens">,
  scale: "compaction" | "native",
): number | null {
  if (scale === "native") {
    return payload.nativeWindowTokens ?? payload.effectiveLimitTokens;
  }
  return payload.effectiveLimitTokens ?? payload.nativeWindowTokens;
}

/** Remaining tokens before the next compaction, or `null` when unknown. */
export function remainingBeforeCompaction(
  payload: Pick<ContextLensPayload, "totalPromptTokens" | "effectiveLimitTokens">,
): number | null {
  if (payload.totalPromptTokens === null || payload.effectiveLimitTokens === null) {
    return null;
  }
  return Math.max(0, payload.effectiveLimitTokens - payload.totalPromptTokens);
}

/**
 * Builds the plain-text report used by both "Copy `/context`" and
 * `updateModelContext`.
 *
 * Only payload fields are used, so the output is already redacted: titles are
 * sanitized on the server and Top-5 labels never carry raw message text.
 */
export function formatContextSummaryText(
  payload: ContextLensPayload,
  locale: Language | string | null | undefined,
): string {
  const lines: string[] = [];
  const title = payload.conversation?.title ?? t(locale, "summary.title");
  lines.push(`${t(locale, "summary.title")} — ${title}`);
  lines.push(`${t(locale, "summary.model")}: ${payload.conversation?.model ?? DASH}`);

  const headline = statusHeadline(locale, payload.status);
  if (headline.length > 0) {
    lines.push(`${t(locale, "summary.state")}: ${headline}`);
  }

  if (payload.totalPromptTokens !== null) {
    const used = formatTokens(payload.totalPromptTokens);
    if (payload.usedFraction !== null && payload.effectiveLimitTokens !== null) {
      lines.push(
        `${t(locale, "summary.context")}: ${used} / ${formatTokens(payload.effectiveLimitTokens)} (${formatPercent(payload.usedFraction)})`,
      );
    } else {
      lines.push(`${t(locale, "summary.context")}: ${used}`);
    }
  }

  const remaining = remainingBeforeCompaction(payload);
  if (remaining !== null) {
    lines.push(t(locale, "summary.remaining", { tokens: formatTokens(remaining) }));
  }

  if (payload.nativeWindowTokens !== null) {
    const source = limitSourceLabel(locale, payload.effectiveLimitSource);
    lines.push(
      `${t(locale, "summary.nativeWindow")}: ${formatTokens(payload.nativeWindowTokens)} (${t(locale, "summary.limitSource", { source })})`,
    );
  }

  if (payload.categories.length > 0) {
    lines.push(`${t(locale, "summary.categories")}:`);
    for (const category of payload.categories) {
      const suffix = category.estimated
        ? t(locale, "summary.estimatedSuffix")
        : t(locale, "summary.exactSuffix");
      lines.push(
        `- ${categoryLabel(locale, category.id)}: ${formatTokens(category.tokens)} (${formatPercent(category.share)}, ${suffix})`,
      );
    }
  } else {
    lines.push(`${t(locale, "summary.categories")}: ${t(locale, "summary.noCategories")}`);
  }

  const cacheParts: string[] = [];
  if (payload.cache.lastTurnHitRate !== null) {
    cacheParts.push(
      t(locale, "summary.cacheLastTurn", {
        percent: formatPercent(payload.cache.lastTurnHitRate),
      }),
    );
  }
  if (payload.cache.activeWindowHitRate !== null) {
    cacheParts.push(
      t(locale, "summary.cacheWindow", {
        percent: formatPercent(payload.cache.activeWindowHitRate),
      }),
    );
  }
  if (cacheParts.length > 0) {
    lines.push(`${t(locale, "summary.cache")}: ${cacheParts.join(" · ")}`);
  }

  if (payload.compaction.count > 0) {
    const saved =
      payload.compaction.totalSavedTokens > 0
        ? ` · ${t(locale, "compaction.totalSaved", {
            tokens: formatTokens(payload.compaction.totalSavedTokens),
          })}`
        : "";
    lines.push(
      `${t(locale, "compaction.count", { count: payload.compaction.count })}${saved}`,
    );
  }

  if (payload.topHeavySteps.length > 0) {
    lines.push(`${t(locale, "summary.heavy")}:`);
    payload.topHeavySteps.forEach((step, index) => {
      const stepLabel = t(locale, "heavy.step", { index: step.stepIndex });
      lines.push(
        `${index + 1}. ${stepKindLabel(locale, step.kind)} · "${step.label}" · ${stepLabel} · ${formatTokens(step.tokens)}`,
      );
    });
  }

  return lines.join("\n");
}

/* -------------------------------------------------------------------------- */
/* 10×10 grid                                                                 */
/* -------------------------------------------------------------------------- */

/** Result of laying categories out over the 100-cell grid. */
export type GridAllocation = {
  /** Cell count per category, in the same order as the input. */
  cells: number[];
  /** Cells left free because the window is not full. */
  empty: number;
  /** Cells occupied by categories (`cells` summed). */
  filled: number;
};

/**
 * Lays the breakdown out on a `totalCells`-cell grid.
 *
 * `cells` always sums to `filled`, `filled + empty === totalCells`, and every
 * non-empty category keeps at least one cell so no slice disappears.
 */
export function allocateGridCells(
  categories: readonly Pick<BreakdownCategory, "tokens" | "share">[],
  usedFraction: number | null,
  totalCells = 100,
): GridAllocation {
  const cellCount = Number.isFinite(totalCells) ? Math.max(1, Math.floor(totalCells)) : 100;
  const cells = new Array<number>(categories.length).fill(0);

  const weights = categories.map((category) =>
    category.tokens > 0 ? (category.share > 0 ? category.share : category.tokens) : 0,
  );
  const active: number[] = [];
  weights.forEach((weight, index) => {
    if (weight > 0) active.push(index);
  });

  if (active.length === 0) {
    return { cells, empty: cellCount, filled: 0 };
  }

  const weightSum = active.reduce((acc, index) => acc + weights[index], 0);
  const fraction =
    typeof usedFraction === "number" && Number.isFinite(usedFraction)
      ? Math.min(1, Math.max(0, usedFraction))
      : 1;

  let filled = Math.round(fraction * cellCount);
  // A visible slice needs at least one cell, and a non-empty breakdown is
  // never drawn as fully empty.
  filled = Math.max(filled, active.length);
  filled = Math.min(filled, cellCount);

  const exact = active.map((index) => (weights[index] / weightSum) * filled);
  let assigned = 0;
  active.forEach((index, position) => {
    cells[index] = Math.max(1, Math.floor(exact[position] ?? 0));
    assigned += cells[index];
  });

  const byRemainder = active
    .map((index, position) => ({
      index,
      remainder: (exact[position] ?? 0) - Math.floor(exact[position] ?? 0),
    }))
    .sort((left, right) => right.remainder - left.remainder);

  let surplus = filled - assigned;

  // Overshoot from the one-cell floor: shrink the largest slices first.
  while (surplus < 0) {
    let changed = false;
    for (const entry of byRemainder) {
      if (surplus === 0) break;
      if (cells[entry.index] > 1) {
        cells[entry.index] -= 1;
        surplus += 1;
        changed = true;
      }
    }
    if (!changed) break;
  }

  // Underflow: hand the remaining cells to the largest fractional parts.
  for (const entry of byRemainder) {
    if (surplus <= 0) break;
    cells[entry.index] += 1;
    surplus -= 1;
  }
  while (surplus > 0) {
    cells[byRemainder[0].index] += 1;
    surplus -= 1;
  }

  const occupied = cells.reduce((acc, value) => acc + value, 0);
  return { cells, empty: Math.max(0, cellCount - occupied), filled: occupied };
}

/** `true` when the payload carries no drawable numbers. */
export function hasDrawableBreakdown(
  payload: Pick<ContextLensPayload, "categories" | "status">,
): boolean {
  return payload.categories.length > 0 && payload.status !== "empty";
}

/** Where a breakdown came from, for tooltips and the settings hint. */
export function breakdownSourceLabel(
  locale: Language | string | null | undefined,
  source: BreakdownSource,
): string {
  if (source === "exact_db") return t(locale, "accuracy.exact");
  if (source === "estimated") return t(locale, "accuracy.estimated");
  return t(locale, "accuracy.none");
}
