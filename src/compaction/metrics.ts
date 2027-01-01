import { RECORD } from "../records.js";
import type { CompactCardData } from "./card.js";

export const METRICS_ENTRY = RECORD.metrics;

/**
 * Итог одного сжатия для разбора после сессии: режим, кэш, размеры, время и расход.
 * Карточка показывает то же владельцу в ленте, здесь те же числа лежат машинно.
 */
export interface CompactMetrics {
	version: 1;
	kind: CompactCardData["kind"];
	trigger?: string;
	/** Причина перехода на обычную сводку. */
	fallbackReason?: string;
	provider?: string;
	model?: string;
	tokensBefore?: number;
	summaryTokens?: number;
	durationMs?: number;
	/** Стоимость обычной сводки. Расход суммаризатора всегда только в observer. */
	cost?: number;
	observer?: CompactCardData["observer"];
	repairAttempts?: number;
	/** Попадание в кэш по принятой попытке: доля в карточке считается от неё. */
	cacheRead?: number;
	cacheInput?: number;
	/** Отмена владельцем или смена контекста: сжатия не было, но попытка видна. */
	outcome?: "saved" | "failed";
	sessionId: string;
}

export function appendMetrics(pi: { appendEntry(type: string, data: CompactMetrics): void }, metrics: CompactMetrics): void {
	pi.appendEntry(METRICS_ENTRY, metrics);
}

/** Собирает запись метрик из тех же полей, что уходят в карточку. */
export function metricsFromCard(card: Omit<CompactCardData, "version">, sessionId: string, outcome: "saved" | "failed"): CompactMetrics {
	const cacheSource = card.usage;
	return {
		version: 1,
		kind: card.kind,
		...(card.trigger ? { trigger: card.trigger } : {}),
		...(card.fallbackReason ? { fallbackReason: card.fallbackReason } : {}),
		...(card.provider ? { provider: card.provider } : {}),
		...(card.model ? { model: card.model } : {}),
		...(card.tokensBefore === undefined ? {} : { tokensBefore: card.tokensBefore }),
		...(card.summaryTokens === undefined ? {} : { summaryTokens: card.summaryTokens }),
		...(card.durationMs === undefined ? {} : { durationMs: card.durationMs }),
		...(card.kind === "observer" || card.usage?.cost?.total === undefined ? {} : { cost: card.usage.cost.total }),
		...(card.observer ? { observer: card.observer } : {}),
		...(card.repairAttempts === undefined ? {} : { repairAttempts: card.repairAttempts }),
		...(cacheSource?.cacheRead === undefined ? {} : { cacheRead: cacheSource.cacheRead }),
		...((cacheSource?.input ?? 0) > 0 ? { cacheInput: (cacheSource?.input ?? 0) + (cacheSource?.cacheRead ?? 0) } : {}),
		outcome,
		sessionId,
	};
}
