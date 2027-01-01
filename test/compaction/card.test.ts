import { expect, test } from "../support/expect.js";
import { cardUsage, estimateSummaryTokens, formatCompactCard, renderCompactCard } from "../../src/compaction/card.js";

test("размер сводки виден сразу, в раскрытии — части без хвоста; старая карточка не додумывает состав", () => {
	const observer = { calls: 2, cost: 0.1, unknown: 1, preparationMs: 42, model: "fixture/lead" };
	const data = { version: 2 as const, tokensBefore: 240_000, summaryTokens: 1700, durationMs: 7 };
	const result = formatCompactCard({ ...data, kind: "observer",
		observer: { ...observer, parts: { memory: 700, plan: 200, sources: 500, files: 300 } } }, "ru");
	expect(result.line).toBe("◆ Суммаризатор · запросов: 2 · известно $0.1000 · без цены: 1 · 240.0k → сводка ~1.7k · передача: 7 ms");
	expect(result.details).toContain("модель суммаризатора: fixture/lead");
	expect(result.line).toContain("без цены: 1");
	expect(result.details.join(" ")).toContain("память: ~700 · план: ~200 · первоисточники: ~500 · файлы: ~300");
	const old = formatCompactCard({ ...data, kind: "standard", observer, fallbackReason: "not-ready" }, "en");
	expect(old.line).toContain("Fallback summary: cost unknown");
	expect(old.details.join(" ")).toContain("reason: summary not ready");
	expect(old.details.join(" ").includes("memory:")).toBe(false);
});

const theme = { fg: (_color: string, text: string) => text };

test("append hit card shows type, cache share, size, time and cost", () => {
    const card = formatCompactCard({ version: 2, kind: "append", trigger: "manual", provider: "openai", model: "gpt-5.6-luna", tokensBefore: 258_796, summaryTokens: 4_100, durationMs: 12_345, usage: { input: 21_000, cacheRead: 237_000, cost: { total: 0.0208 } } }, "ru");
	expect(card.line).toBe("◆ append compact · cache hit 92% · 258.8k → summary ~4.1k · 12.3 s · $0.0208");
	expect(card.tone).toBe("normal");
	expect(card.details).toContain("модель: openai/gpt-5.6-luna");
	expect(card.details).toContain("cache: read 237.0k / input 258.0k (92%)");
});

test("cache miss and fallback are warnings; fallback names the reason", () => {
    expect(formatCompactCard({ version: 2, kind: "append", durationMs: 1_000, usage: { input: 100, cacheRead: 0, cost: { total: 0.08 } } }, "en").tone).toBe("warning");
    const fallback = formatCompactCard({ version: 2, kind: "standard", fallbackReason: "insufficient-window", tokensBefore: 258_796, summaryTokens: 3_000, usage: { input: 250_000, cacheRead: 0, cost: { total: 0.0451 } } }, "ru");
	expect(fallback.line).toBe("◆ standard compact · append fallback (insufficient-window) · 258.8k → summary ~3.0k · $0.0451");
	expect(fallback.tone).toBe("warning");
	expect(fallback.details).toContain("причина fallback: insufficient-window");
});

test("fallback card keeps append and standard economics separate", () => {
    const card = formatCompactCard({ version: 2, kind: "standard", fallbackReason: "invalid-result", tokensBefore: 1_000, summaryTokens: 100, durationMs: 3_000, appendDurationMs: 1_200, appendCacheStatus: "unknown", appendUsage: { input: 40, cacheRead: 0, cost: { total: 0.007 } }, usage: { input: 100, cacheRead: 0, cost: { total: 0.02 } } }, "en");
    expect(card.line).toContain("$0.0200");
    expect(card.line).toContain("append $0.0070");
    expect(card.details).toContain("append time: 1.2 s · cache unknown");
    expect(card.details).toContain("append cost: append $0.0070");
    expect(card.details).toContain("cost: $0.0200");
});

test("cache unavailable is explicit and not a miss warning", () => {
    const card = formatCompactCard({ version: 2, kind: "append", appendCacheStatus: "unavailable", appendDurationMs: 1_000, usage: { input: 100, cost: { total: 0.01 } } }, "en");
    expect(card.line).toContain("cache unavailable");
    expect(card.tone).toBe("normal");
});
test("no-usage fallback still shows separate append economics", () => {
    const preflight = formatCompactCard({ version: 2, kind: "standard", fallbackReason: "insufficient-window", appendCacheStatus: "not-attempted", durationMs: 2_000, usage: { input: 100, cost: { total: 0.02 } } }, "en");
    expect(preflight.line).toContain("append $0.0000");
    const failed = formatCompactCard({ version: 2, kind: "standard", fallbackReason: "request-failed", appendCacheStatus: "unknown", durationMs: 2_000, usage: { input: 100, cost: { total: 0.02 } } }, "en");
    expect(failed.details).toContain("append cost: append unknown");
});

test("plain standard compact without usage stays neutral and tolerates missing fields", () => {
    const card = formatCompactCard({ version: 2, kind: "standard" }, "en");
	expect(card.line).toBe("◆ standard compact · ? → summary ?");
	expect(card.tone).toBe("normal");
});

test("renderer shows details only when expanded", () => {
    const data = { version: 2 as const, kind: "append" as const, tokensBefore: 1_000, summaryTokens: 100, durationMs: 1_000, usage: { input: 10, cacheRead: 90, cost: { total: 0.01 } } };
	expect(renderCompactCard(data, false, theme, "ru").render(200)).toHaveLength(1);
	expect(renderCompactCard(data, true, theme, "ru").render(200).length).toBeGreaterThan(3);
});

test("estimates summary tokens only from text", () => {
	expect(estimateSummaryTokens("x".repeat(40))).toBe(10);
	expect(estimateSummaryTokens(undefined)).toBeUndefined();
});

test("после повтора карточка берёт кэш от принятой попытки, а стоимость от всех", () => {
	// Тот же случай, что и в отрисовке ниже, но через выбор usage: без принятой попытки доля считалась бы по сумме.
	const spent = { input: 84_567, cacheRead: 2_304, cost: { total: 0.018 } };
	const accepted = { input: 40_916, cacheRead: 2_304, cost: { total: 0.0084 } };
	expect(cardUsage({ usedAppend: true, accepted, spent })).toEqual({ appendUsage: accepted });
	// Отвергнутая попытка без расхода: суммы совпадают, и отдельное поле показало бы ту же стоимость дважды.
	expect(cardUsage({ usedAppend: true, accepted, spent: accepted })).toEqual({});
	expect(cardUsage({ usedAppend: true, accepted })).toEqual({ appendUsage: accepted });
	expect(cardUsage({ usedAppend: true, spent })).toEqual({});
	expect(cardUsage({ usedAppend: false, accepted, spent })).toEqual({ appendUsage: spent });
	const card = formatCompactCard({ version: 2, kind: "append", appendCacheStatus: "hit", tokensBefore: 40_901, summaryTokens: 606, appendDurationMs: 4_170, appendAttempts: 2, usage: spent, ...cardUsage({ usedAppend: true, accepted, spent }) }, "ru");
	expect(card.line).toContain("cache hit 5%");
	expect(card.line).toContain("$0.0180");
});

test("удачный append показывает своё время и не выдумывает отдельный расход", () => {
	const card = formatCompactCard({ version: 2, kind: "append", appendCacheStatus: "hit", tokensBefore: 40_901, summaryTokens: 606, appendDurationMs: 19_100, usage: { input: 84_600, cacheRead: 2_300, cost: { total: 0.018 } } }, "ru");
	expect(card.line).toBe("◆ append compact · cache hit 3% · 40.9k → summary ~606 · 19.1 s · $0.0180");
	expect(card.details.some((detail) => detail.includes("append стоимость"))).toBe(false);
	expect(card.details).toContain("append время: 19.1 s · cache hit");
});

test("доля кэша считается по принятой попытке, а стоимость — по всем", () => {
	const card = formatCompactCard({
		version: 2, kind: "append", appendCacheStatus: "hit", tokensBefore: 40_901, summaryTokens: 606, appendDurationMs: 4_170, appendAttempts: 2,
		usage: { input: 84_567, cacheRead: 2_304, cost: { total: 0.018 } },
		appendUsage: { input: 40_916, cacheRead: 2_304, cost: { total: 0.0084 } },
	}, "ru");
	// 2.3k кэша из 43.2k принятой попытки — 5%, а не 3% от суммы двух запросов.
	expect(card.line).toContain("cache hit 5%");
	expect(card.line).toContain("$0.0180");
	expect(card.details).toContain("попытки append: 2");
	expect(card.details).toContain("cache: read 2.3k / input 43.2k (5%)");
});
