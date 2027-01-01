import { DEFAULT_COMPACTION_SETTINGS, estimateTokens, sessionEntryToContextMessages } from "@earendil-works/pi-coding-agent";
import { estimateSummaryTokens, observerPrice } from "../compaction/card.js";
import { say } from "../language.js";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { isGoalCustomEntry } from "../goal/state.js";
import type { Usage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, SessionBeforeCompactEvent, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { CompactCapability } from "../compaction/compact-budget.js";
import { collectFileLists, formatFileHints, withoutFileTracking } from "../compaction/file-hints.js";
import type { SummarySettings } from "../compaction/language.js";
import { isHumanUserMessage, isNativeCompactionMessage } from "../compaction/checkpoint.js";
import { combineUsage, requestSummary, summaryGuard } from "../compaction/summary.js";
import { workContinuationLines } from "../goal/prompts.js";
import type { ThreadGoal } from "../goal/types.js";
import { RECORD, STATUS_KEY, withCurrentRecordNames } from "../records.js";
import { isChildReport } from "../compaction/observer.js";
import { historyRequest } from "../compaction/history.js";
import { historyStart, previousSources, sourceAppendix, wakeSignals } from "./history-sources.js";
import type { GoalSession } from "./goal-session.js";

const PREPARATION_LEAD = 20_000;

// Обычная сессия использует пустой goalId. Записи разных целей не смешиваем.
interface Observation {
	version: 2;
	goalId: string;
	model: string;
	through: string;
	fingerprint: string;
	called: boolean;
	usage?: Usage;
	summary?: string;
	durationMs?: number;
	workRevision?: number;
}

function observed(entry: SessionEntry, goalId: string): Observation | undefined {
	if (entry.type !== "custom" || entry.customType !== RECORD.observer) return;
	const data = entry.data as Partial<Observation> | undefined;
	if (data?.version === 2 && data.goalId === goalId && typeof data.through === "string" && typeof data.model === "string" &&
		typeof data.called === "boolean" && (data.summary === undefined || typeof data.summary === "string")) return data as Observation;
	return;
}

// Повтор Pi скрывает ответ до того, как он мог попасть в накопленную сводку.
// Любая неоднозначная правка требует штатного сжатия, а не чтения сырой истории.
function retryDeletions(entries: SessionEntry[]): Set<string> | undefined {
	const hidden = new Set<string>();
	let failed: string | undefined;
	for (const entry of entries) {
		if (entry.type === "message") {
			const m = entry.message;
			failed = m.role === "assistant" && (m.stopReason === "error" || m.stopReason === "length") ? entry.id : undefined;
		} else if (entry.type === "context_edit") {
			if (!failed || entry.replacement !== null || entry.targetId !== failed) return;
			hidden.add(failed);
			failed = undefined;
		} else if (entry.type === "compaction" || entry.type === "branch_summary" ||
			(entry.type === "custom" && entry.customType === RECORD.observer)) failed = undefined;
	}
	return hidden;
}

function windowState(branch: SessionEntry[], goalId: string, sessionId: string) {
	const wakes = wakeSignals(branch, sessionId);
	const origin = historyStart(branch, goalId);
	const cut = branch.findLastIndex(e => e.type === "compaction");
	const compact = cut >= origin ? branch[cut] : undefined;
	const recordEntries = branch.slice(Math.max(origin, cut + 1)).filter(e => observed(e, goalId));
	const records = recordEntries.map(e => observed(e, goalId)!);
	let latest = records.findLast(r => r.summary);
	let previous = "";
	if (compact?.type === "compaction") {
		// В переданной сводке есть и дословные цитаты. Повторно их не пересказываем.
		const details = compact.details as { historyEntry?: string } | undefined;
		const saved = branch.slice(origin, cut).find(e => e.id === details?.historyEntry);
		const history = saved && observed(saved, goalId);
		previous = history?.summary ?? withoutFileTracking(compact.summary, [compact.details]).replace(/\[entry:[^\]]+\]/g, "");
	}
	// Пока шёл запрос, перед записью сжатия могли появиться новые сообщения.
	// У обычной сводки нет своего курсора: передаём весь оставленный Pi хвост.
	let start = cut + 1;
	if (compact?.type === "compaction") {
		const details = compact.details as { observerGoalId?: string; observerThrough?: string } | undefined;
		const kept = branch.findIndex(e => e.id === compact.firstKeptEntryId);
		const last = details?.observerGoalId === goalId ? branch.findIndex(e => e.id === details.observerThrough) : -1;
		if (kept >= 0) start = Math.max(kept, last < cut ? last + 1 : 0);
	}
	// Учитываем и правки в оставленном хвосте. Такие окна передаём штатному
	// механизму Pi: он уже применил замены и удаления к подготовленным сообщениям.
	start = Math.max(start, origin);
	const scope = branch.slice(origin);
	const lastEdit = branch.findLastIndex(e => e.type === "context_edit");
	const hidden = lastEdit < origin ? new Set<string>() : retryDeletions(scope);
	const edited = !hidden || scope.some(e => isNativeCompactionMessage(e, branch));
	// Сохраняем адреса границ в исходной ветке. Правку оставляем для проверки свежести.
	const visible = (from: number, to?: number) => {
		const part = branch.slice(from, to);
		return hidden?.size ? part.filter(e => !hidden.has(e.id)) : part;
	};
	const cursor = latest ? branch.findIndex(e => e.id === latest?.through) : -1;
	if (edited || cursor < start) latest = undefined;
	else start = cursor + 1;
	const entries = visible(start).filter(e => e.type === "message"
		? e.message.role !== "user" || (!wakes.has(e.id) && isHumanUserMessage(e, branch))
		: e.type === "branch_summary" || (e.type === "custom_message" && (e.display || isChildReport(e))));
	const changed = (from: number) => branch.slice(from).some((e, i) => !wakes.has(e.id) &&
		(revoked(e) || changedContract(branch, e, from + i)));

	const latestId = latest ? recordEntries[records.lastIndexOf(latest)]?.id : undefined;
	return { records, wakes, changed, latestId, latest, previous: latest?.summary ?? previous, entries, edited, origin, start, visible };
}

function charges(records: Observation[], route: string) {
	let usage: Usage | undefined;
	let preparationMs = 0, cost = 0, unknown = 0, calls = 0;
	const routes = new Set<string>();
	for (const record of records) {
		if (!record.called) continue;
		calls++;
		preparationMs += record.durationMs ?? 0;
		routes.add(record.model);
		usage = combineUsage(usage, record.usage);
		const amount = record.usage?.cost?.total;
		if (amount !== undefined && Number.isFinite(amount)) cost += amount;
		else unknown++;
	}
	return { usage, observer: { calls, unknown, cost, preparationMs, model: [...routes].join(", ") || route } };
}

function contract(goal: ThreadGoal | undefined, session: GoalSession) {
	if (!goal) return "";
	const snapshot = session.continuationSnapshot();
	return JSON.stringify({ objective: goal.objective, agreement: goal.agreement, decisions: goal.selfDecided,
		plan: snapshot?.workState, stale: snapshot?.workStateStale, activeDecisions: snapshot?.activeDecisions });
}

// Текущий отпечаток не замечает временной смены договора с возвратом прежнего текста.
// Пауза той же цели не меняет договор. Допустимость работы на паузе проверяет mode.
function changedContract(branch: SessionEntry[], entry: SessionEntry, index: number) {
	if (entry.type !== "custom" || entry.customType !== RECORD.goal) return false;
	const data = entry.data;
	if (!isGoalCustomEntry(data) || data.kind === "clear") return true;
	if (data.kind !== "set") return false;
	for (let i = index - 1; i >= 0; i--) {
		const previous = branch[i];
		if (previous?.type !== "custom" || previous.customType !== RECORD.goal) continue;
		if (!isGoalCustomEntry(previous.data) || previous.data.kind === "clear") return true;
		if (previous.data.kind === "set") return !isDeepStrictEqual(terms(previous.data.goal), terms(data.goal));
	}
	return true;
}

function terms(goal: ThreadGoal) {
	const { usage, updatedAt, completionCheck, pause, status, ...rest } = goal;
	return { ...rest, status: status === "paused" ? "active" : status };
}

// Исполнитель может продолжать работу, пока строится история. Изменение
// полномочий или источника в этом промежутке требует новой сверки.
function revoked(entry: SessionEntry) {
	return entry.type === "branch_summary" || entry.type === "context_edit" || entry.type === "model_change" ||
		(entry.type === "message" && (entry.message.role === "user" ||
			(entry.message.role === "toolResult" && entry.message.toolName === "ask_user")));
}

/** Pi сам перенесёт хвост. До его начала нельзя потерять даже ответ инструмента. */
function covered(branch: SessionEntry[], state: ReturnType<typeof windowState>, kept: string) {
	const boundary = branch.findIndex(e => e.id === kept);
	if (boundary < state.origin || !state.latest) return false;
	return !state.visible(state.start, boundary).some(e => {
		// В конце хода Pi может напомнить о промежуточном отчёте. Это
		// служебный сигнал одного хода, а не новый факт работы или ввод.
		if (e.type !== "custom_message") return e.type === "message" || e.type === "branch_summary";
		const details = e.details as { kind?: string; goalId?: string } | undefined;
		return e.display || e.customType !== RECORD.progressDue || details?.kind !== "progress_due" ||
			details.goalId !== state.latest?.goalId;
	});
}


/** Оставляем место до следующей подготовки и учитываем фактический хвост: один ход может быть больше настройки Pi. */
function fitsWindow(summary: string, branch: SessionEntry[], p: SessionBeforeCompactEvent["preparation"], limit?: number) {
	if (!limit || !Number.isFinite(limit)) return false;
	const boundary = branch.findIndex(e => e.id === p.firstKeptEntryId);
	if (boundary < 0) return false;
	let tail = 0;
	for (const entry of branch.slice(boundary)) {
		for (const message of sessionEntryToContextMessages(entry)) tail += estimateTokens(message);
	}
	// Оценка Pi в четыре символа на токен слишком оптимистична для длинных цитат.
	// Для нового текста берём верхнюю оценку по байтам UTF-8, включая подсказки файлов.
	const available = limit - Math.max(tail, p.settings.keepRecentTokens) - Math.min(limit / 2, PREPARATION_LEAD);
	return Buffer.byteLength(summary, "utf8") <= available;
}

/** Ручной выбор живёт на ветке. Выключение привязано к конкретной цели, а не ко всем будущим. */
export function createObserver(pi: ExtensionAPI, session: GoalSession, settings: SummarySettings,
	capability: (ctx: ExtensionContext) => CompactCapability, threshold: (ctx: ExtensionContext) => number | undefined,
	recoveringGoalId?: () => string | undefined) {
	const service = process.env.PI_SUBAGENT_CHILD === "1" || !!process.env.PI_EVAL_SESSION_CONTRACT;
	let pending: { cancel: () => void } | undefined;
	function mode(ctx: ExtensionContext) {
		const goal = session.getGoal();
		const active = goal?.status === "active" || (goal?.status === "paused" && goal.goalId === recoveringGoalId?.()) ? goal : undefined;
		const sessionId = ctx.sessionManager.getSessionId();
		const entry = ctx.sessionManager.getBranch().findLast(e => e.type === "custom" && e.customType === RECORD.twinSwitch &&
			(e.data as { sessionId?: string } | undefined)?.sessionId === sessionId);
		const choice = entry?.type === "custom" ? entry.data as { on: boolean; offGoalId?: string } : undefined;
		const manual = choice?.on === true;
		const automatic = !service && ctx.mode === "tui" && !!active && choice?.offGoalId !== active.goalId;
		return { enabled: manual || automatic, manual, goal: active, goalId: active?.goalId ?? "", switchId: entry?.id };
	}
	function select(ctx: ExtensionContext, on: boolean) {
		reset();
		pi.appendEntry(RECORD.twinSwitch, { sessionId: ctx.sessionManager.getSessionId(), on,
			...(!on ? { offGoalId: session.getGoal()?.goalId } : {}) });
	}
	function reset() {
		if (!pending) return;
		try {
			pending.cancel();
		} catch {
			// Ошибка записи расхода не должна помешать остановке или смене цели.
			console.warn(say("Не удалось зафиксировать отмену фоновой сводки.", "Could not record background summary cancellation."));
		} finally {
			pending = undefined;
		}
	}
	function identity(ctx: ExtensionContext, scope: ReturnType<typeof mode>) {
		const m = ctx.model;
		const goal = scope.goal;
		return createHash("sha256").update(JSON.stringify([ctx.sessionManager.getSessionId(), scope.switchId, scope.goalId,
			goal?.objective, goal?.agreement, goal?.selfDecided, m?.provider, m?.id, m?.api, m?.baseUrl, settings.summaryLanguage])).digest("hex");
	}
	const safe = () => !session.runIsForeign() && !session.hasUnconfirmedWrite();

	function inspect(ctx: ExtensionContext, scope: ReturnType<typeof mode>) {
		const branch = withCurrentRecordNames(ctx.sessionManager.getBranch());
		const state = windowState(branch, scope.goalId, ctx.sessionManager.getSessionId());
		const fingerprint = identity(ctx, scope);
		const stale = state.edited || !safe() || (!!state.latest &&
			(state.latest.fingerprint !== fingerprint || state.changed(state.start)));
		return { branch, state, fingerprint, stale };
	}

	// Оценка нужна только для выбора момента обновления. Передача проверяет реальную границу Pi.
	function refreshDue(ctx: ExtensionContext, entries: SessionEntry[], lead: number) {
		const settings = pi.getSettings?.().compaction;
		const route = `${ctx.model?.provider}/${ctx.model?.id}`;
		const keep = settings?.modelOverrides?.[route]?.keepRecentTokens ?? settings?.keepRecentTokens ?? DEFAULT_COMPACTION_SETTINGS.keepRecentTokens;
		// В узком хвосте следующий результат может вытеснить все промежуточные шаги.
		if (keep < lead) return true;
		let tokens = 0;
		for (const entry of entries) {
			for (const message of sessionEntryToContextMessages(entry)) tokens += estimateTokens(message);
			if (tokens >= keep * 0.75) return true;
		}
		return false;
	}

	function status(ctx: ExtensionContext) {
		const { state, stale } = inspect(ctx, mode(ctx));
		const { observer: bill } = charges(state.records, "");
		const last = state.records.at(-1);
		const ready = state.latest?.summary;
		const price = observerPrice(bill.unknown && !bill.cost ? undefined : bill.cost, settings.summaryLanguage);
		const parts = [
			pending && say("готовлю сводку", "preparing summary"),
			stale ? say("контекст изменился", "context changed") : ready
				? say(`память до ${state.latest?.through}: ~${estimateSummaryTokens(ready)} токенов`, `memory through ${state.latest?.through}: ~${estimateSummaryTokens(ready)} tokens`)
				: !last && !pending && say("подготовка ещё не началась", "not started"),
			last && !last.summary && say("последняя попытка без сводки", "last attempt produced no summary"),
			say(`новых событий: ${state.entries.length}`, `new events: ${state.entries.length}`),
			say(`завершено запросов: ${bill.calls}`, `finished requests: ${bill.calls}`),
			bill.unknown && bill.cost ? say(`известно ${price}, без цены: ${bill.unknown}`, `${price} known, unpriced: ${bill.unknown}`) : price,
		];
		return parts.filter(Boolean).join(" · ");
	}

	/** Запускаем только вблизи порога. Новый ход не ждёт ответа и не повторяет сбой без нового ввода. */
	function turn(ctx: ExtensionContext) {
		const model = ctx.model;
		if (pending || !model || ctx.signal?.aborted || !safe()) return;
		const limit = threshold(ctx);
		const tokens = ctx.getContextUsage?.()?.tokens;
		if (!limit || tokens == null || tokens >= limit) return;
		const lead = Math.min(limit / 2, PREPARATION_LEAD);
		if (tokens < limit - lead) return;
		const scope = mode(ctx);
		if (!scope.enabled) return;
		const { branch, state, fingerprint, stale } = inspect(ctx, scope);
		const through = state.entries.at(-1)?.id;
		if (state.edited || !through) return;
		if (state.latest && !stale && !refreshDue(ctx, state.entries, lead)) return;
		const last = state.records.at(-1);
		// После успеха windowState уже отрезал обработанные записи. Новая работа
		// продвигает сводку и без реплики владельца. Сбой без нового ввода не повторяем.
		if (!last?.summary && last?.fingerprint === fingerprint &&
			!state.changed(branch.findIndex(e => e.id === last.through) + 1)) return;
		const history = historyRequest({ previous: state.previous, goal: contract(scope.goal, session), entries: state.entries,
			previousSources: previousSources(state.visible(state.origin, state.start), scope.goalId) });
		const controller = new AbortController();
		const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)]);
		const id = ctx.sessionManager.getSessionId();
		const started = Date.now();
		const record: Observation = { version: 2, through, fingerprint, goalId: scope.goalId, called: false,
			model: `${model.provider}/${model.id}`, workRevision: session.continuationSnapshot()?.workRevision ?? 0 };
		const current = () => {
			if (pending !== job || ctx.sessionManager.getSessionId() !== id) return false;
			const now = ctx.sessionManager.getBranch();
			return branch.every((entry, i) => now[i]?.id === entry.id) &&
				!now.slice(branch.length).some(e => e.type === "compaction" || e.type === "context_edit");
		};
		// Результат и отмена конкурируют за одну запись. После отмены ответ не может попасть в новое окно.
		const finish = (summary?: string) => {
			if (pending !== job) return;
			const valid = current();
			pending = undefined;
			ctx.ui.setStatus(STATUS_KEY.twin, undefined);
			if (!valid) return;
			if (summary && safe() && identity(ctx, mode(ctx)) === fingerprint) record.summary = summary;
			record.durationMs = Date.now() - started;
			pi.appendEntry(RECORD.observer, record);
		};
		const job = { cancel: () => { controller.abort(); finish(); } };
		const validate = summaryGuard(ctx, model, signal, current);
		pending = job;
		ctx.ui.setStatus(STATUS_KEY.twin, say("Суммаризатор: готовлю сводку", "Summarizer: preparing summary"));
		void requestSummary(ctx, history.prompt, Math.min(6144, model.maxTokens), signal, {
			model, signal, validate, capability: capability(ctx),
			observer: { sessionId: id + ":observer:" + scope.goalId, sending: () => { record.called = true; },
				received: usage => { if (usage) record.usage = usage; },
				history: { tools: history.tools, accept: calls => history.apply(calls).summary } },
		}).then(result => finish(result.text), () => finish()).catch(() => {
			// Контекст может закрыться до записи. Черновик не переносим в следующую сессию.
			if (pending === job) pending = undefined;
		});
	}

	/** Синхронно берём готовый префикс или возвращаем причину для обычного сжатия. */
	function compact(ctx: ExtensionContext, event: SessionBeforeCompactEvent) {
		const waiting = !!pending;
		reset();
		const scope = mode(ctx);
		if (!scope.enabled) return;
		const branch = withCurrentRecordNames(ctx.sessionManager.getBranch());
		const state = windowState(branch, scope.goalId, ctx.sessionManager.getSessionId());
		const { usage, observer } = charges(state.records, ctx.model ? ctx.model.provider + "/" + ctx.model.id : "");
		const fallback = (reason: string) => ({ observer, reason });
		if (event.customInstructions) return fallback("custom-instructions");
		if (state.edited || !safe()) return fallback("context-changed");
		const latest = state.latest;
		const p = event.preparation;
		if (!latest?.summary || !state.latestId) return fallback(waiting ? "not-ready" : state.records.length ? "request-failed" : "not-started");
		if (latest.fingerprint !== identity(ctx, scope) || state.changed(state.start)) return fallback("context-changed");
		if (!covered(branch, state, p.firstKeptEntryId)) return fallback("uncovered");
		const snapshot = scope.goal ? session.continuationSnapshot() : undefined;
		// Ревизия в журнале описывает вход запроса. В пересказе может остаться более старый план.
		const plan = snapshot?.workState
			? "\n\n" + workContinuationLines(snapshot).join("\n") : "";
		const sources = sourceAppendix(state.visible(state.origin), p.firstKeptEntryId, state.wakes);
		const order = plan || state.entries.length ? say(
			"Память на момент подготовки. Сверь её с планом и более поздними сообщениями, прежде чем повторять действия.\n",
			"Memory at preparation time. Check the plan and later messages before repeating any action.\n") : "";
		const memory = order + latest.summary;
		const summary = memory + plan + sources;
		const files = collectFileLists(p.fileOps, event.branchEntries);
		const hints = formatFileHints(files, [...p.messagesToSummarize, ...p.turnPrefixMessages], summary);
		const transfer = summary + hints;
		if (!fitsWindow(transfer, branch, p, threshold(ctx))) return fallback("oversized");
		const parts = { memory: estimateSummaryTokens(memory), plan: estimateSummaryTokens(plan),
			sources: estimateSummaryTokens(sources), files: estimateSummaryTokens(hints) };
		return { observer: { ...observer, parts }, compaction: {
			summary: transfer, firstKeptEntryId: p.firstKeptEntryId, tokensBefore: p.tokensBefore,
			details: { ...files, historyEntry: state.latestId, observerGoalId: scope.goalId, observerThrough: latest.through }, ...(usage ? { usage } : {}),
		} };
	}

	return { mode, select, turn, compact, reset, status };
}
