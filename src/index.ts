import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { GoalGate } from "./core/model.js";
import { loadSummarySettings } from "./compaction/language.js";
import { loadProviderRetryConfig, type ProviderRetryConfig } from "./goal/provider-retry-config.js";
import { createPolicyRecoveryState } from "./goal/policy-recovery.js";
import { setLanguage } from "./language.js";
import { registerCompaction } from "./shell/compaction.js";
import { CoreDriver } from "./shell/driver.js";
import { registerGoalContinuation } from "./shell/goal-continuation.js";
import { registerGoal } from "./shell/goal-events.js";
import { createGoalSession } from "./shell/goal-session.js";
import { registerTickets } from "./shell/tickets.js";

/**
 * Собирает расширение: одно ядро, к нему подключены обвязки цели и сжатия.
 * Возвращает модуль цели, чтобы тесты проверяли собранное расширение, а не его части.
 * Поведение описано решениями в docs/adr/.
 */
export function compose(pi: ExtensionAPI, retryConfig: ProviderRetryConfig = loadProviderRetryConfig()) {
	const settings = loadSummarySettings();
	setLanguage(settings.summaryLanguage);
	// Цель регистрируется первой: перед сводкой она убирает свои служебные записи из входа сжатия.
	const goal = createGoalSession(pi);
	registerGoal(pi, goal);
	const driver = new CoreDriver();
	// Продолжение регистрируется последним: на запуске сессии и смене ветки оно видит уже
	// восстановленную цель и новую эпоху ядра.
	let gate = (): GoalGate => "absent";
	const tickets = registerTickets(pi, driver, () => gate());
	let cancelDeferredWakes = (): void => {};
	const policyRecovery = createPolicyRecoveryState();
	const compaction = registerCompaction(pi, settings, driver, tickets, (ctx, reason) => continuation.thresholdFailed(ctx, reason), () => gate(), () => cancelDeferredWakes(), goal, policyRecovery);
	const continuation = registerGoalContinuation(pi, goal, driver, tickets, retryConfig, compaction.requestPolicyRecovery, policyRecovery);
	gate = continuation.gate;
	cancelDeferredWakes = continuation.cancelDeferredWakes;
	goal.bindRunHooks(continuation.hooks);
	driver.bind((effect, ctx) => {
		tickets.execute(effect);
		compaction.execute(effect, ctx);
		continuation.execute(effect, ctx);
	});
	return { goal };
}

const duplicateProbe = "pi-goal-compact:loaded";

export default function goalCompact(pi: ExtensionAPI): void {
	// Отдельные копии не делят память модуля, но Pi вызывает подписчиков общей шины
	// синхронно при emit и снимает подписки при выгрузке расширений.
	let occupied = false;
	pi.events.emit(duplicateProbe, () => { occupied = true; });
	if (occupied) return;

	compose(pi);
	pi.events.on(duplicateProbe, (answer) => {
		if (typeof answer === "function") answer();
	});
}
