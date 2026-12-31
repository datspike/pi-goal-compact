import { say } from "../language.js";
import type { BeforeAgentStartEvent, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { registerGoalCommand } from "../goal/commands.js";
import { assistantTurnTokens, hasGoalProgressToolCall, isAbortedAssistantMessage, isToolUseAssistantMessage, type AssistantTurnMessage } from "../goal/goal-accounting.js";
import { filterGoalCompactionInput } from "../goal/goal-compaction.js";
import { GOAL_OBSERVABILITY_ENTRY_TYPE, renderGoalObservabilityEntry } from "../goal/goal-observability.js";
import { isGoalProjectionEvent } from "../goal/goal-projection-reducer.js";
import {
  answeredQuestionCallIds,
  chatReportText,
  createGoalProgressEntryComponent,
  formatGoalProgressReport,
  goalProgressInstruction,
  GOAL_PROGRESS_DUE_CUSTOM_TYPE,
  GOAL_PROGRESS_ENTRY_TYPE,
  GOAL_PROGRESS_INSTRUCTION_CUSTOM_TYPE,
  GOAL_PROJECTION_ENTRY_TYPE,
  isGoalReportEntry,
} from "../goal/goal-reports.js";
import { onRecoverySuccessfulTurn, onRecoveryUserInput, recoveryPhaseBlocksContinuation } from "../goal/recovery-machine.js";
import { isAssistantContextOverflow, isErrorAssistantMessage, reasonFromRecoveryPendingAttention } from "../goal/recovery.js";
import { goalToolLoadout, registerCreateGoalTool, registerGoalTools, type ToolHost } from "../goal/tools.js";
import { isAutonomousResearch, researchModelInput, researchQuestionBlocked, RESEARCH_QUESTION_TOOL } from "../goal/research-autonomy.js";
import { CUSTOM_ENTRY_TYPE } from "../goal/types.js";
import { LEGACY_RECORD_NAMES, RECORD } from "../records.js";
import { rejectedBusyRpc } from "./input.js";
import type { GoalSession } from "./goal-session.js";
import { assembleWindow, compactedOwnerReplies, goalAtCompaction } from "../goal/window.js";

/** Скрытые сообщения PiRetry продолжают работу цели и не считаются чужим запуском. */
const RETRY_CARRIERS = new Set(["pi-retry:retry", "pi-retry:continue"]);

/** Запуск от чужого расширения: его не учитывают в цели и не продолжают (строка реестра Ц31). */
function isForeignRun(event: BeforeAgentStartEvent): boolean {
  if (event.messageType === "user" || "prompt" in event) return false;
  const type = event.message.customType;
  return type !== CUSTOM_ENTRY_TYPE && type !== RECORD.ticket && type !== RECORD.manualProviderRetry && !RETRY_CARRIERS.has(type);
}

/** Регистрирует для каждой записи ленты рисовальщик под новым и прежним именем. */
function registerEntryRenderers(pi: ExtensionAPI): void {
  const renderers: Record<string, Parameters<ExtensionAPI["registerEntryRenderer"]>[1]> = {
    // Отчёты первой версии остаются читаемыми; новые рисуются один раз из события документа.
    [GOAL_PROGRESS_ENTRY_TYPE]: (entry, options) => {
      if (!isGoalReportEntry(entry.data)) return undefined;
      const lines = formatGoalProgressReport(entry.data, options.expanded);
      return lines ? createGoalProgressEntryComponent(lines) : undefined;
    },
    [GOAL_OBSERVABILITY_ENTRY_TYPE]: renderGoalObservabilityEntry,
    [GOAL_PROJECTION_ENTRY_TYPE]: (entry) => {
      if (!isGoalProjectionEvent(entry.data)) return undefined;
      switch (entry.data.kind) {
        case "goal_created": return createGoalProgressEntryComponent([say(`★ Цель создана: ${entry.data.goal.objective}`, `★ Goal created: ${entry.data.goal.objective}`)]);
        case "goal_completed": return createGoalProgressEntryComponent([say(`✓ Цель завершена: ${entry.data.goal.objective}`, `✓ Goal completed: ${entry.data.goal.objective}`)]);
        case "progress_reported": {
          const summary = entry.data.report.summary?.trim();
          return summary ? createGoalProgressEntryComponent(summary.split("\n")) : undefined;
        }
        case "decision_recorded": return createGoalProgressEntryComponent([say(`◆ Решение: ${entry.data.entry.title}`, `◆ Decision: ${entry.data.entry.title}`), entry.data.entry.decision]);
        default: return undefined;
      }
    },
  };
  for (const [type, render] of Object.entries(renderers)) pi.registerEntryRenderer(type, render);
  for (const [legacy, current] of Object.entries(LEGACY_RECORD_NAMES)) {
    const render = renderers[current];
    if (render) pi.registerEntryRenderer(legacy, render);
  }
}

/**
 * Обвязка цели: инструменты, команды, лента и события Pi, которые ведут жизнь цели —
 * восстановление из журнала, ввод владельца, учёт времени и токенов, отчёты, пауза по обрыву.
 */
export function registerGoal(pi: ExtensionAPI, session: GoalSession): void {
  registerEntryRenderers(pi);
  const toolHost: ToolHost = {
    getGoal: () => session.goalForDisplay(),
    hasFreshOwnerReply: session.hasFreshOwnerReply,
    getGoalWorkingState: session.getGoalWorkingState,
    getGoalHistory: session.getGoalHistory,
    updateGoalWork: session.updateGoalWork,
    getReportState: session.getReportState,
    setGoal: session.setGoal,
    waitForGoalProjection: session.waitForGoalProjection,
    resumeGoal: session.resumeGoal,
    amendGoal: session.amendGoal,
    completeGoal: session.completeGoal,
    reportGoal: session.reportGoal,
    recordGoalDecision: session.recordGoalDecision,
    getFeatures: session.getFeatures,
    addSelfDecided: session.addSelfDecided,
    setSelfDecidedState: session.setSelfDecidedState,
    recordGoalPaperCut: session.recordGoalPaperCut,
    updateGoalPaperCut: session.updateGoalPaperCut,
    repairGoalNote: session.repairGoalNote,
  };
  registerGoalTools(pi, toolHost);
  // Описание `create_goal` зависит от выключателя Д5, а настройки читаются при старте сессии.
  let askBeforeGoal = true;
  const refreshToolRules = (): void => {
    const next = session.getFeatures().askBeforeGoal;
    if (next === askBeforeGoal) return;
    askBeforeGoal = next;
    registerCreateGoalTool(pi, toolHost, { askBeforeGoal: next });
  };
  registerGoalCommand(pi, {
    getGoal: () => session.goalForDisplay(),
    setGoal: session.setGoal,
    waitForGoalProjection: session.waitForGoalProjection,
    clearGoal: session.clearGoal,
    showGoalSnapshot: session.showGoalSnapshot,
    getGoalResumeFailure: session.getGoalResumeFailure,
    getGoalResumeEpoch: session.getGoalResumeEpoch,
    invalidateResumeInstructions: session.invalidateResumeInstructions,
    cancelProviderLimitAutoResume: (_goalId, ctx) => session.cancelProviderLimitAutoResume(ctx),
  });

  // Без цели модели объявлен только create_goal (решение 0013). Pi хранит набор в журнале и сам
  // восстанавливает его при открытии сессии и смене ветки; здесь набор сверяется с целью.
  // Смена посреди окна уходит провайдеру системным сообщением перед следующим запросом, но если
  // обработчик `context` меняет окно (после сжатия — всегда), Pi сворачивает её в начало окна.
  // Поэтому закрытие не снимает инструменты сразу: это делают старт сессии, смена ветки и сжатие.
  const syncGoalTools = (allowRemoval: boolean): void => {
    const goal = session.getGoal();
    const active = pi.getActiveTools();
    const next = goalToolLoadout(active, goal !== null && goal.status !== "complete", allowRemoval);
    if (next.length === active.length && next.every((name) => active.includes(name))) return;
    pi.setActiveTools(next);
  };

  let terminalUsageAccounted = false;
  let terminalFallbackHandled = false;
  let agentEndHandled = false;
  const activeToolCalls = new Map<string, string>();
  // Не вычитаем ожидание, если в этом же интервале исполняется другой инструмент.
  const refreshAccountingWait = (ctx: ExtensionContext): void => {
    const names = [...activeToolCalls.values()];
    session.accounting.setWaiting(ctx, names.length > 0 && names.every((name) => name === "bg_wait" || name === "ask_user"));
  };

  const refreshToolActivity = (): void => {
    const name = [...activeToolCalls.values()].at(-1);
    session.status.setActivity(name ? { label: say(`инструмент: ${name}`, `tool: ${name}`) } : null);
  };
  const resetRun = (): void => {
    session.markRun(false);
    activeToolCalls.clear();
  };
  // Запрос соседнего расширения обслуживает только уже загруженная сессия.
  let loadedSessionId: string | undefined;
  pi.events.on("pi-goal-compact:active-goal", raw => {
    if (!loadedSessionId || !raw || typeof raw !== "object") return;
    const { sessionId, accept } = raw as { sessionId?: unknown; accept?: unknown };
    if (sessionId !== loadedSessionId || typeof accept !== "function" || session.hasUnconfirmedWrite()) return;
    const goal = session.getGoal();
    if (goal?.status === "active") accept(goal.goalId);
  });

  const reload = async (ctx: ExtensionContext, sameSessionTree = false): Promise<void> => {
    loadedSessionId = undefined;
    resetRun();
    session.status.setActivity(null, { refresh: false });
    await session.reloadFromSession(ctx, sameSessionTree);
    loadedSessionId = ctx.sessionManager.getSessionId();
    session.accountingState.activeGoalId = null;
    session.accountingState.lastAccountedAt = null;
    session.accountingState.waiting = false;
    if (!ctx.isIdle()) session.accounting.beginAccounting();
  };

  pi.on("session_start", async (_event, ctx) => { await reload(ctx); refreshToolRules(); syncGoalTools(true); });
  pi.on("session_tree", async (_event, ctx) => { await reload(ctx, true); refreshToolRules(); syncGoalTools(true); });

  const resumeOnWord = async (text: string, ctx: ExtensionContext) => {
    if (text.trim().toLowerCase() !== say("продолжи", "continue") || session.getGoal()?.status !== "paused") return;
    const resumed = await session.resumeGoal(ctx);
    if (!resumed.ok && ctx.hasUI) ctx.ui.notify(resumed.message, "warning");
  };

  pi.on("input", async (event, ctx) => {
    if (rejectedBusyRpc(event, ctx)) return undefined;
    // Слово владельца снимает накопленные попытки восстановления после ошибок.
    if (event.source !== "extension") {
      session.status.dismissCompletedGoal(ctx);
      onRecoveryUserInput(session.recovery);
    }
    session.noteInput(event, ctx);
    if (event.source !== "extension") session.status.refreshUi(ctx);
    // Одно слово «продолжи» (в английском варианте — «continue») — явное разрешение возобновить цель на паузе (Ц06).
    // Другие формы, в том числе слово чужого языка, остаются на толкование модели через resume_goal.
    if (event.source === "interactive" && !event.streamingBehavior) await resumeOnWord(event.text, ctx);
    return undefined;
  });

  pi.on("message_start", async ({ message }, ctx) => {
    if (message.role === "custom" && message.customType === "recall:peer") {
      session.noteUntrustedInput();
      return;
    }
    if (message.role === "custom" && message.customType === "recall:capri") {
      session.noteCapriMessage(ctx.sessionManager.getSessionId(), message.content, message.details);
      return;
    }
    if (message.role !== "user") return;
    const content = message.content;
    const blocks = typeof content === "string" ? [] : content.filter(block => block.type === "text");
    const text = typeof content === "string" ? content : blocks.length === 1 ? blocks[0]?.text ?? null : null;
    const images = typeof content === "string" ? 0 : content.length - blocks.length;
    if (session.noteUserMessage(text, ctx.sessionManager.getSessionId(), message.timestamp, ctx.hasPendingMessages(), images) && text) {
      await resumeOnWord(text, ctx);
    }
  });

  pi.on("before_agent_start", async (event) => {
    // Команды /gc, /gr и другие меняют цель в простое; набор сверяется до первого запроса прогона.
    syncGoalTools(false);
    session.markRun(isForeignRun(event), event.messageType === "user" || "prompt" in event);
    if (session.runIsForeign()) return undefined;
    // Напоминание об отчёте уходит в ход между вызовами инструментов, а не в системный промпт:
    // изменённый префикс сбросил бы кэш провайдера для всего запроса.
    session.reports.maybeMarkDue(session.getGoal(), session.getTurnIndex());
    return undefined;
  });

  // Напоминание действует один запуск; в следующем окне оно гасится.
  // Начало окна собирается здесь же: договорённость или реплики владельца после сводки сжатия.
  pi.on("context", async (event, ctx) => {
    if (session.runIsForeign()) return undefined;
    let changed = false;
    const messages = event.messages.map((message) => {
      if (message.role !== "custom" || message.customType !== GOAL_PROGRESS_INSTRUCTION_CUSTOM_TYPE) return message;
      changed = true;
      return { ...message, content: say("Это напоминание об отчёте устарело, не обращай на него внимания.", "This expired run-scoped progress reminder must be ignored."), display: false };
    });
    const branch = ctx.sessionManager.getBranch();
    const current = session.getGoal();
    const assembled = assembleWindow(messages, {
      goal: goalAtCompaction(branch, current) ?? current,
      features: session.getFeatures(),
      ownerReplies: compactedOwnerReplies(branch),
    });
    if (assembled) return { messages: assembled };
    return changed ? { messages } : undefined;
  });

  pi.on("context_with_system", event => {
    const current = session.getGoal();
    if (!isAutonomousResearch(current)) return undefined;
    return { messages: researchModelInput(event.messages, current) };
  });
  pi.on("tool_call", event => {
    if (event.toolName === RESEARCH_QUESTION_TOOL && isAutonomousResearch(session.getGoal())) {
      return { block: true, reason: researchQuestionBlocked() };
    }
    return undefined;
  });

  pi.on("agent_start", async () => {
    if (session.runIsForeign()) return;
    session.noteAgentRun();
    terminalUsageAccounted = false;
    terminalFallbackHandled = false;
    agentEndHandled = false;
  });

  pi.on("turn_start", async (event, ctx) => {
    if (session.runIsForeign()) return;
    session.setTurnIndex(event.turnIndex);
    terminalUsageAccounted = false;
    terminalFallbackHandled = false;
    agentEndHandled = false;
    activeToolCalls.clear();
    session.accountingState.waiting = false;
    session.accounting.beginAccounting();
    session.status.setActivity({ label: say("модель формирует ответ", "model is responding") });
    session.status.refreshUi(ctx);
  });

  pi.on("tool_execution_start", async (event, ctx) => {
    if (session.runIsForeign()) return;
    activeToolCalls.set(event.toolCallId ?? `${event.toolName}:${session.getTurnIndex() ?? "unknown"}`, event.toolName);
    refreshToolActivity();
    refreshAccountingWait(ctx);
    session.status.refreshUi(ctx);
  });

  pi.on("tool_execution_end", async (event, ctx) => {
    // create_goal и закрытие меняют набор уже к следующему запросу этого прогона.
    syncGoalTools(false);
    if (session.runIsForeign()) return;
    activeToolCalls.delete(event.toolCallId ?? `${event.toolName}:${session.getTurnIndex() ?? "unknown"}`);
    if (activeToolCalls.size === 0) session.status.setActivity({ label: event.isError ? say(`ошибка инструмента: ${event.toolName}`, `tool error: ${event.toolName}`) : say(`завершён инструмент: ${event.toolName}`, `tool finished: ${event.toolName}`) });
    else refreshToolActivity();
    refreshAccountingWait(ctx);
    session.status.refreshUi(ctx);
    session.accounting.accountProgress(ctx, !session.isContinuationHeld(), 0, true);
    session.maybeFlushRuntime("runtime");
  });

  pi.on("turn_end", async (event, ctx) => {
    if (session.runIsForeign()) return;
    activeToolCalls.clear();
    session.status.setActivity(null);
    if (terminalFallbackHandled) return;
    const message = event.message as AssistantTurnMessage;
    for (const id of answeredQuestionCallIds(event.message, event.toolResults)) {
      session.noteOwnerAnswer();
      session.reports.noteQuestionAnswer(session.getGoal(), id);
    }
    if (!isToolUseAssistantMessage(message)) session.reports.finishQuestionAnswer();
    session.accounting.accountProgress(ctx, !session.isContinuationHeld(), assistantTurnTokens(message));
    terminalUsageAccounted = true;
    session.flush("runtime");
    if (isAbortedAssistantMessage(message)) {
      session.pauseForAbort(ctx);
      return;
    }
    // Ошибку разбирает конец прогона, когда Pi закончит свои повторы.
    if (isErrorAssistantMessage(message as Parameters<typeof isErrorAssistantMessage>[0])) return;
    if (isAssistantContextOverflow(message as Parameters<typeof isAssistantContextOverflow>[0], ctx.model?.contextWindow ?? 0)) {
      session.beginOverflowRecovery(ctx);
      return;
    }
    // Удачный ход обнуляет счётчики повторов, внимание к ошибке остаётся до слова владельца.
    onRecoverySuccessfulTurn(session.recovery, event.message as Parameters<typeof onRecoverySuccessfulTurn>[1]);
    const goal = session.getGoal();
    if (goal?.status === "active" && !hasGoalProgressToolCall(message)) session.reports.completeAssistantTurn(goal, event.turnIndex, chatReportText(message));
    session.reports.maybeMarkDue(goal, event.turnIndex);
    // Напоминание подхватывается перед следующим запросом к модели. После финального ответа
    // его не шлём: оно вызвало бы лишний ход.
    if (goal && isToolUseAssistantMessage(message) && !session.isContinuationHeld() && !recoveryPhaseBlocksContinuation(session.recovery.phase)) {
      const reason = session.reports.consumeInstruction(goal);
      if (reason) {
        pi.sendMessage(
          { customType: GOAL_PROGRESS_DUE_CUSTOM_TYPE, content: goalProgressInstruction(reason), display: false, details: { kind: "progress_due", goalId: goal.goalId, reason } },
          { deliverAs: "steer" },
        );
      }
    }
  });

  pi.on("agent_end", async (event, ctx) => {
    if (session.runIsForeign()) {
      session.endUserTurn();
      return;
    }
    activeToolCalls.clear();
    session.status.setActivity(null);
    if (agentEndHandled) return;
    agentEndHandled = true;
    session.reports.resetInstructionForNextRun();
    const messages = event.messages as AssistantTurnMessage[];
    const aborted = messages.filter(isAbortedAssistantMessage);
    const lastAssistant = [...messages].reverse().find((message) => message.role === "assistant");
    if (lastAssistant && lastAssistant.stopReason !== "toolUse") session.reports.finishQuestionAnswer();
    // Ход, оборванный до turn_end, и ход под удержанием учитываются здесь, один раз.
    const held = session.isContinuationHeld();
    const fallback = !terminalUsageAccounted && ((held && lastAssistant !== undefined) || aborted.length > 0);
    const tokens = !fallback ? 0 : held && lastAssistant ? assistantTurnTokens(lastAssistant) : aborted.reduce((sum, message) => sum + assistantTurnTokens(message), 0);
    if (!terminalFallbackHandled) {
      session.accounting.accountProgress(ctx, false, tokens, true);
      if (fallback) {
        terminalUsageAccounted = true;
        terminalFallbackHandled = true;
      }
      session.flush("runtime");
    }
    session.accountingState.activeGoalId = null;
    session.accountingState.lastAccountedAt = null;
    session.accountingState.waiting = false;
    if (aborted.length > 0) session.pauseForAbort(ctx);
    session.endUserTurn();
  });

  pi.on("session_before_compact", async (event, ctx) => {
    filterGoalCompactionInput(event.preparation);
    session.accounting.accountProgress(ctx, false, 0, true);
    session.flush("runtime");
  });

  pi.on("session_compact", async (_event, ctx) => {
    // Окно после сжатия начинается заново, поэтому снятие набора здесь кэш не сбрасывает.
    syncGoalTools(true);
    session.flush("runtime");
    session.reports.markCompactionDue(session.getGoal(), session.getTurnIndex());
    session.status.refreshUi(ctx);
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    loadedSessionId = undefined;
    resetRun();
    session.endUserTurn();
    session.accounting.accountProgress(ctx, false, 0, true);
    session.flush("runtime");
    // Незавершённое восстановление не переживает закрытие: цель уходит на техническую паузу,
    // а строка статуса очищается уже после неё.
    const pending = session.getGoal()?.status === "active" ? reasonFromRecoveryPendingAttention(session.recovery.attention) : null;
    if (pending) session.pauseForShutdown(ctx, pending);
    else session.resetRecovery();
    session.status.stopStatusRefresh(true);
  });
}
