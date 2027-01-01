import { RECORD } from "../records.js";
import { Text } from "@earendil-works/pi-tui";

/** Карточка итога compact: сохраняется в сессии после compaction и рисуется в ленте Pi. */
export const COMPACT_CARD_TYPE = RECORD.card;

export type CompactCardKind = "append" | "standard" | "observer";

export interface CompactCardUsage {
	input?: number;
	cacheRead?: number;
	cost?: { total?: number };
}

export interface CompactCardData {
    version: 2;
    kind: CompactCardKind;
    /** Запросы двойника за окно: cost — известная часть в долларах, unknown — число запросов без цены. */
    observer?: { calls: number; unknown: number; cost: number; preparationMs: number; model: string;
        parts?: { memory: number; plan: number; sources: number; files: number } };
    /** Почему вместо append или сводки двойника выполнено обычное сжатие. */
    fallbackReason?: string;
    trigger?: string;
    provider?: string;
    model?: string;
    tokensBefore?: number;
    /** Оценка размера summary в токенах; хвост контекста сюда не входит. */
    summaryTokens?: number;
    /** Время standard compact; appendDurationMs остаётся отдельным. */
    durationMs?: number;
    appendDurationMs?: number;
    appendUsage?: CompactCardUsage;
    /** Сколько всего попыток append ушло в модель: повтор тоже тратит бюджет и его видно в карточке. */
    appendAttempts?: number;
    appendCacheStatus?: string;
    repairAttempts?: number;
    /** Расход выбранного режима. При запасной сводке запросы двойника учтены отдельно. */
    usage?: CompactCardUsage;
}

/**
 * Какие usage попадают в карточку.
 * Стоимость всегда считается по всем попыткам, а доля кэша при удачном append — по принятой:
 * после повтора это разные числа, и по общей сумме кэш выглядел бы хуже, чем он есть.
 */
export function cardUsage(input: { usedAppend: boolean; accepted?: CompactCardUsage; spent?: CompactCardUsage }): { appendUsage?: CompactCardUsage } {
	if (input.usedAppend) {
		const accepted = input.accepted;
		if (!accepted) return {};
		// Отдельное поле нужно только тогда, когда принятая попытка дешевле общих попыток:
		// иначе карточка показала бы одну и ту же сумму дважды как расход и как расход append.
		const spent = input.spent;
		const same = spent !== undefined && spent.input === accepted.input && (spent.cacheRead ?? 0) === (accepted.cacheRead ?? 0) && (spent.cost?.total ?? 0) === (accepted.cost?.total ?? 0);
		return same ? {} : { appendUsage: accepted };
	}
	return input.spent ? { appendUsage: input.spent } : {};
}

export interface CompactCardText {
	line: string;
	details: string[];
	/** warning: fallback или cache miss; иначе обычный цвет. */
	tone: "normal" | "warning";
}

function tokens(value: number | undefined, approximate = false): string {
	if (typeof value !== "number" || !Number.isFinite(value)) return "?";
	const text = value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(Math.round(value));
	return approximate ? `~${text}` : text;
}

/** Оценка токенов summary: ~4 символа на токен. */
export function estimateSummaryTokens(summary: string): number;
export function estimateSummaryTokens(summary: unknown): number | undefined;
export function estimateSummaryTokens(summary: unknown): number | undefined {
	return typeof summary === "string" ? Math.ceil(summary.length / 4) : undefined;
}

/** Одна шкала цены для итога окна и отдельного запроса, который его не дождался. */
export function observerPrice(amount: number | undefined, language: "ru" | "en"): string {
    if (amount === undefined || !Number.isFinite(amount)) return language === "ru" ? "цена неизвестна" : "cost unknown";
    return amount > 0 && amount < 0.0001 ? "<$0.0001" : `$${amount.toFixed(4)}`;
}

function observerCard(data: CompactCardData, ru: boolean, context: string, size: string): CompactCardText {
    const { observer } = data;
    const fallback = data.kind === "standard";
    const language = ru ? "ru" : "en";
    const unknown = observerPrice(undefined, language);
    const line: string[] = [];
    const details: string[] = [];
    if (fallback) {
        const cost = data.usage?.cost?.total;
        line.push(`${ru ? "Запасная сводка" : "Fallback summary"}: ${cost === undefined ? unknown : `$${cost.toFixed(4)}`}`);
        if (data.fallbackReason) {
            const reasons: Record<string, string> = ru ? {
                "not-started": "подготовка не началась до порога",
                "not-ready": "сводка ещё не готова",
                "request-failed": "нет пригодного ответа",
                "custom-instructions": "особые указания к сжатию",
                "context-changed": "изменился контекст",
                uncovered: "сводка не охватывает все изменения до хвоста",
                oversized: "сводка с поручениями слишком велика",
            } : {
                "not-started": "preparation did not start before the threshold",
                "not-ready": "summary not ready",
                "request-failed": "no usable response",
                "custom-instructions": "custom compaction instructions",
                "context-changed": "context changed",
                uncovered: "changes not covered before the kept tail",
                oversized: "summary with primary sources too large",
            };
            details.push((ru ? "причина: " : "reason: ") + (reasons[data.fallbackReason] ?? data.fallbackReason));
        }
        if (data.provider || data.model) details.push(`${ru ? "модель сводки" : "summary model"}: ${[data.provider, data.model].filter(Boolean).join("/")}`);
    }
    line.push(ru ? "Суммаризатор" : "Summarizer this window", `${ru ? "запросов" : "requests"}: ${observer?.calls ?? "?"}`);
    if (!observer || (observer.unknown > 0 && observer.cost === 0)) {
        line.push(unknown);
    } else {
        const cost = observerPrice(observer.cost, language);
        if (observer.unknown > 0) line.push(ru ? `известно ${cost}` : `${cost} known`);
        else line.push(cost);
    }
    if (observer?.unknown) line.push(`${ru ? "без цены" : "unpriced"}: ${observer.unknown}`);
    line.push(size);
    if (data.durationMs !== undefined) line.push(`${fallback ? (ru ? "обычное сжатие" : "standard compaction") : (ru ? "передача" : "handover")}: ${data.durationMs} ms`);
    const parts = observer?.parts;
    if (parts && !fallback) {
        const labels = ru ? ["память", "план", "первоисточники", "файлы"] : ["memory", "plan", "sources", "files"];
        details.push([parts.memory, parts.plan, parts.sources, parts.files]
            .map((count, i) => `${labels[i]}: ${tokens(count, true)}`).join(" · "));
    }
    if (observer?.preparationMs !== undefined) details.push(`${ru ? "подготовка в фоне" : "background"}: ${observer.preparationMs} ms`);
    if (observer?.model) details.push(`${ru ? "модель суммаризатора" : "summarizer model"}: ${observer.model}`);
    details.push(context, ru ? "последняя сводка: /context twin show" : "latest summary: /context twin show");
    return { line: `◆ ${line.join(" · ")}`, details, tone: fallback ? "warning" : "normal" };
}

export function formatCompactCard(data: CompactCardData, language: "ru" | "en"): CompactCardText {
    const ru = language === "ru";
    const withObserver = data.kind === "observer" || (data.kind === "standard" && data.observer);
    const size = `${tokens(data.tokensBefore)} → ${withObserver && ru ? "сводка" : "summary"} ${tokens(data.summaryTokens, true)}`;
    const context = `${ru ? "контекст" : "context"}: ${size} (${ru ? "хвост не учтён" : "kept tail not counted"})`;
    if (withObserver) return observerCard(data, ru, context, size);
    const usage = data.usage;
    const appendUsage = data.appendUsage;
    // Доля кэша считается по принятой попытке: сумма попыток занижала бы её только из-за повтора.
    const cacheSource = data.kind === "append" && appendUsage ? appendUsage : usage;
    const cacheRead = cacheSource?.cacheRead;
    const numericCacheRead = typeof cacheRead === "number";
    const input = (cacheSource?.input ?? 0) + (numericCacheRead ? cacheRead : 0);
    const hasUsage = Boolean(cacheSource) && input > 0;
    const cacheShare = hasUsage && numericCacheRead ? Math.round((cacheRead / input) * 100) : undefined;
    const derivedAppendCacheStatus = data.kind === "append" && numericCacheRead ? (cacheRead > 0 ? "hit" : "miss") : undefined;
    const appendCacheStatus = data.appendCacheStatus ?? derivedAppendCacheStatus;
    const cache = data.kind === "append" && appendCacheStatus && appendCacheStatus !== "not-attempted" ? appendCacheStatus === "hit" && cacheShare !== undefined ? `cache hit ${cacheShare}%` : `cache ${appendCacheStatus}` : undefined;
    // У удачного append своего общего времени нет: в строке показываем время самой append-сводки.
    const elapsedMs = typeof data.durationMs === "number" ? data.durationMs : data.appendDurationMs;
    const duration = typeof elapsedMs === "number" ? `${(elapsedMs / 1000).toFixed(1)} s` : undefined;
    const costValue = usage?.cost?.total;
    const cost = typeof costValue === "number" ? `$${costValue.toFixed(4)}` : undefined;
    const appendCost = appendUsage?.cost?.total;
    // Отдельный расход append нужен только там, где он не стал итоговым: при удачном append это и есть общая стоимость.
    const appendCostText = typeof appendCost === "number"
        ? `append $${appendCost.toFixed(4)}`
        : data.kind === "append"
            ? undefined
            : appendCacheStatus === "not-attempted" ? "append $0.0000" : appendCacheStatus ? "append unknown" : undefined;
    const fallback = data.fallbackReason !== undefined;
    const label = data.kind === "append" ? "append compact" : fallback ? `standard compact · append fallback (${data.fallbackReason})` : "standard compact";
    const line = ["◆ " + label, cache, size, duration, cost, fallback ? appendCostText : undefined].filter(Boolean).join(" · ");
    const details: string[] = [];
    details.push(`${ru ? "тип" : "type"}: ${data.kind}${data.trigger ? ` · ${data.trigger}` : ""}`);
    if (data.provider || data.model) details.push(`${ru ? "модель" : "model"}: ${[data.provider, data.model].filter(Boolean).join("/")}`);
    if (fallback) details.push(`${ru ? "причина fallback" : "fallback reason"}: ${data.fallbackReason}`);
    details.push(context);
    if (hasUsage) details.push(`cache: read ${tokens(cacheRead)} / input ${tokens(input)}${cacheShare !== undefined ? ` (${cacheShare}%)` : ""}`);
    else if (data.kind === "append" && appendCacheStatus && appendCacheStatus !== "not-attempted") details.push(`cache: ${appendCacheStatus}`);
    if (duration) details.push(`${ru ? "время" : "time"}: ${duration}${data.repairAttempts ? ` · repair ${data.repairAttempts}` : ""}`);
    if (typeof data.appendDurationMs === "number") details.push(`${ru ? "append время" : "append time"}: ${(data.appendDurationMs / 1000).toFixed(1)} s${appendCacheStatus ? ` · cache ${appendCacheStatus}` : ""}`);
    // Нулевой кэш может значить и промах, и то, что провайдер его не сообщает: второй случай не промах.
    if (data.kind === "append" && appendCacheStatus === "miss") details.push(ru ? "кэш: провайдер не сообщил попадания (промах или нет данных)" : "cache: provider reported no hit (miss or no data)");
    if ((data.appendAttempts ?? 0) > 1) details.push(`${ru ? "попытки append" : "append attempts"}: ${data.appendAttempts}`);
    if (appendCostText) details.push(`${ru ? "append стоимость" : "append cost"}: ${appendCostText}`);
    if (cost) details.push(`${ru ? "стоимость" : "cost"}: ${cost}`);
    const tone = fallback || (data.kind === "append" && appendCacheStatus === "miss") ? "warning" : "normal";
    return { line, details, tone };
}

/** Компонент ленты Pi: свёрнутая строка или строка с подробностями при раскрытии. */
export function renderCompactCard(data: CompactCardData, expanded: boolean, theme: { fg(color: string, text: string): string }, language: "ru" | "en"): Text {
	const card = formatCompactCard(data, language);
	const lines = [theme.fg(card.tone === "warning" ? "warning" : "accent", card.line), ...(expanded ? card.details.map((detail) => theme.fg("dim", `  ${detail}`)) : [])];
	return new Text(lines.join("\n"), 1, 0);
}
