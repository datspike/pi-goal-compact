import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { COMPACT_WINDOW_MARGIN, resolveCompactCapability, type CompactCapabilityOverride } from "../compaction/compact-budget.js";
import { COMPACTION_RESERVE, formatFooter, resolvePolicy, type ContextMode } from "../compaction/policy.js";
import { appendMode, restoreMode } from "../compaction/session-mode.js";
import { STATUS_KEY, withCurrentRecordNames } from "../records.js";
import type { Say } from "../language.js";
import type { proxyCatalog } from "./proxy-catalog.js";
import { notice } from "./notice.js";

export interface WindowMode {
	readonly explanation: (ctx: ExtensionContext) => string;
	readonly mode: () => ContextMode;
	readonly policy: (ctx: ExtensionContext) => ReturnType<typeof resolvePolicy>;
	readonly capability: (ctx: ExtensionContext) => ReturnType<typeof resolveCompactCapability>;
	/** Вместимость отдельной модели, например суммаризатора после отказа провайдера. */
	readonly capabilityFor: (ctx: ExtensionContext, model: NonNullable<ExtensionContext["model"]>) => ReturnType<typeof resolveCompactCapability>;
	/** Pi меняет модель по просьбе самого расширения: это не выбор владельца. */
	readonly isInternalTransition: () => boolean;
	readonly restore: (ctx: ExtensionContext) => Promise<void>;
	readonly select: (ctx: ExtensionContext, next: ContextMode) => Promise<void>;
	readonly afterCompaction: (ctx: ExtensionContext) => Promise<void>;
	readonly modelChanged: (ctx: ExtensionContext) => Promise<void>;
	readonly updateFooter: (ctx: ExtensionContext, suffix?: string) => void;
}

/**
 * Режимы окна economy, long-once, long-chat и off (строка реестра С01).
 * Окно меняется только у текущей модели и только в пределах её объявленных
 * возможностей; режим хранится в журнале сессии.
 */
export function createWindowMode(pi: ExtensionAPI, say: Say, overrides: readonly CompactCapabilityOverride[], catalog?: ReturnType<typeof proxyCatalog>): WindowMode {
	let mode: ContextMode = "economy";
	let useActualWindowFallback = false;
	let internalModelTransition = false;
	let windowErrorNotified = false;
	let lastWindowError = "";

	// Для рабочего окна и сводки используем один и тот же маршрут. Временное
	// окно модели и цена токена не подтверждают её вместимость.
	const declared = (ctx: ExtensionContext) => ctx.model && ctx.modelRegistry.find(ctx.model.provider, ctx.model.id)?.contextWindow;
	const serviceFor = (ctx: ExtensionContext, model: ExtensionContext["model"]) => {
		const registered = model && ctx.modelRegistry.find(model.provider, model.id);
		const manual = model && overrides.some(o => o.provider === model.provider && o.model === model.id && o.baseUrl === model.baseUrl);
		const base = model ? resolveCompactCapability(model, registered?.contextWindow, overrides)
			: { window: 0, source: "unsupported", outputLimitEnforced: false };
		if (!catalog || !model || manual) return { capability: base, reason: manual ? "manual" : "" };
		const result = catalog.lookup(model, registered);
		return { reason: result.reason, capability: result.window
			? { window: result.window, source: result.reason, outputLimitEnforced: false } : base };
	};
	const service = (ctx: ExtensionContext) => serviceFor(ctx, ctx.model);
	const capability = (ctx: ExtensionContext) => service(ctx).capability;
	const capabilityFor = (ctx: ExtensionContext, model: NonNullable<ExtensionContext["model"]>) => serviceFor(ctx, model).capability;
	const resolved = (ctx: ExtensionContext) => {
		const route = capability(ctx);
		// Pi запускает сжатие по contextWindow модели, не по цифре в статусе.
		// Запас до порога оставляем на последний ход и инструкции сводки.
		const maxOutput = ctx.model?.maxTokens ?? 0;
		const reserve = route.outputLimitEnforced ? Math.min(maxOutput, COMPACTION_RESERVE) : maxOutput;
		const compactInputLimit = maxOutput > 0 ? route.window - reserve - COMPACT_WINDOW_MARGIN : 0;
		return resolvePolicy(mode, ctx.model, declared(ctx), { sessionOverrideWindow: route.window, compactInputLimit });
	};
	const policy = (ctx: ExtensionContext) => {
		const current = resolved(ctx);
		const actualWindow = ctx.model?.contextWindow;
		return !useActualWindowFallback || !actualWindow || actualWindow <= 0 ? current : {
			...current,
			mode,
			window: actualWindow,
			threshold: mode === "off" ? undefined : Math.floor(actualWindow * 0.75),
			source: mode === "off" ? "off" as const : "fallback" as const,
		};
	};
	let footerSuffix = "";
	const updateFooter = (ctx: ExtensionContext, suffix?: string): void => {
		if (suffix !== undefined) footerSuffix = suffix;
		if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY.context, formatFooter(ctx.getContextUsage()?.tokens, policy(ctx)) + footerSuffix);
	};
	const setMode = (next: ContextMode): void => {
		if (mode !== next) { mode = next; appendMode(pi, next); }
	};
	const setModelInternally = async (model: Parameters<ExtensionAPI["setModel"]>[0]): Promise<boolean> => {
		internalModelTransition = true;
		try {
			return await pi.setModel(model);
		} finally {
			internalModelTransition = false;
		}
	};
	/** Применяет окно режима к текущей модели; при сбое откатывает модель и честно показывает фактическое окно. */
	const ensureWindow = async (ctx: ExtensionContext, fallbackMode: ContextMode = "economy"): Promise<boolean> => {
		useActualWindowFallback = false;
		windowErrorNotified = false;
		const target = resolved(ctx);
		if (target.mode !== mode) { setMode("economy"); await ensureWindow(ctx); updateFooter(ctx); return false; }
		if (!ctx.model || target.window <= 0 || ctx.model.contextWindow === target.window) { lastWindowError = ""; return true; }
		const previousModel = ctx.model;
		const thinkingLevel = pi.getThinkingLevel();
		const restorePreviousModel = async (): Promise<boolean> => {
			const matchesPrevious = () => ctx.model?.provider === previousModel.provider && ctx.model?.id === previousModel.id && ctx.model?.contextWindow === previousModel.contextWindow;
			if (matchesPrevious()) return true;
			try {
				if (!await setModelInternally(previousModel)) return false;
				pi.setThinkingLevel(thinkingLevel);
				return matchesPrevious();
			} catch {
				return false;
			}
		};
		try {
			if (!await setModelInternally({ ...ctx.model, contextWindow: target.window })) throw new Error("setModel returned false");
			pi.setThinkingLevel(thinkingLevel);
		} catch {
			const restored = await restorePreviousModel();
			let safeMode = false;
			if (restored) {
				setMode(fallbackMode);
				safeMode = ctx.model?.contextWindow === resolved(ctx).window;
				useActualWindowFallback = !safeMode;
			} else {
				setMode("economy");
				useActualWindowFallback = true;
			}
			const message = safeMode
				? say("Не удалось применить окно контекста; сохранён прежний режим", "Could not apply the context window; retained the previous mode")
				: say("Не удалось применить окно контекста и восстановить согласованное окно; отображается фактическое окно, повторите выбор economy", "Could not apply the context window or restore a consistent window; showing the actual window, select economy again");
			updateFooter(ctx);
			// Проверка окна идёт перед каждым ходом: одинаковый сбой одной модели не повторяем,
			// но новая модель или режим сообщаются заново.
			// Ключ повторяет маршрут модели: смена api или baseUrl — это тоже другой сбой.
			const errorKey = `${ctx.model?.provider}/${ctx.model?.id}/${ctx.model?.api}/${ctx.model?.baseUrl}@${target.window}:${mode}:${message}`;
			if (errorKey !== lastWindowError) notice(ctx, message, "error");
			lastWindowError = errorKey;
			windowErrorNotified = true;
			return false;
		}
		// Успешное применение снимает запомненную ошибку: следующий сбой сообщится снова.
		lastWindowError = "";
		updateFooter(ctx);
		return true;
	};

	return {
		mode: () => mode,
		explanation(ctx) {
			if (!catalog) return "";
			const { reason } = service(ctx);
			const messages: Record<string, string> = {
				manual: say("ручная настройка", "manual override"),
				CLIProxyAPI: "CLIProxyAPI",
				pending: say("Pi: каталог загружается", "Pi: catalog loading"),
				unavailable: say("Pi: каталог недоступен", "Pi: catalog unavailable"),
				missing: say("Pi: модели нет в каталоге", "Pi: model not listed"),
				ambiguous: say("Pi: нет однозначной карточки", "Pi: ambiguous catalog entry"),
				"limits-mismatch": say("Pi: лимиты не совпали", "Pi: limits differ"),
				"route-mismatch": say("Pi: маршрут не совпал", "Pi: route mismatch"),
			};
			return messages[reason] ? "; " + messages[reason] : "";
		},
		policy,
		capability,
		capabilityFor,
		isInternalTransition: () => internalModelTransition,
		updateFooter,
		async restore(ctx) {
			mode = restoreMode(withCurrentRecordNames(ctx.sessionManager.getEntries()));
			const ready = catalog?.start(ctx.modelRegistry.getAll());
			if (ready && (mode === "long-once" || mode === "long-chat")) await ready;
			await ensureWindow(ctx);
			updateFooter(ctx);
		},
		async select(ctx, next) {
			const previousMode = mode;
			setMode(next);
			if (!(await ensureWindow(ctx, previousMode)) && next !== "economy" && !windowErrorNotified) {
				notice(ctx, say("Для этого маршрута нет подтверждённого окна больше economy; оставлен economy", "No window larger than economy is verified for this route; economy is retained"), "error");
			}
			updateFooter(ctx);
		},
		async afterCompaction(ctx) {
			if (mode === "long-once") { setMode("economy"); await ensureWindow(ctx, "long-once"); }
			else if (mode === "long-chat") await ensureWindow(ctx);
			updateFooter(ctx);
		},
		async modelChanged(ctx) {
			await ensureWindow(ctx);
			updateFooter(ctx);
		},
	};
}
