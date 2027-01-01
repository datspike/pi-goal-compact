/**
 * Проверка моделей TLA+ одной командой.
 *
 * Исправная модель обязана пройти, а каждая намеренная поломка — нарушить
 * своё свойство. Свойство, которое ни разу не падало, ничего не доказывает,
 * поэтому поломки входят в проверку наравне с исправной моделью.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const FORMAL = join(ROOT, "formal");
const CACHE = join(FORMAL, ".cache");
const JAR = join(CACHE, "tla2tools.jar");
const JAR_URL = "https://github.com/tlaplus/tlaplus/releases/download/v1.8.0/tla2tools.jar";
/** Контрольная сумма из описания релиза v1.8.0 на GitHub. */
const JAR_SHA256 = "e1f11b75c4b5bc4478ba0ac5cb6ae28e40a01b0016bc33e0aa97da22dfdbcd7f";

interface Run {
  model: "Continuation" | "Agreement" | "ModelTransfer" | "ProviderRetry" | "Recovery" | "PolicyRecovery" | "Delegation" | "OwnerQueue" | "Brief";
  bug: string;
  /** Имя нарушенного свойства или null для исправной модели. */
  expect: string | null;
  meaning: string;
}

export const RUNS: readonly Run[] = [
  { model: "Brief", bug: "none", expect: null, meaning: "готовая фоновая передача" },
  { model: "Brief", bug: "freeze", expect: "P34_Refresh", meaning: "готовая память перестала продвигаться" },
  { model: "Brief", bug: "everyTurn", expect: "P34_Refresh", meaning: "повтор без достаточного роста" },
  { model: "Brief", bug: "waitAtCut", expect: "P30_NoWait", meaning: "ожидание наблюдателя при сжатии" },
  { model: "Brief", bug: "ignoreChange", expect: "P31_OnlyCovered", meaning: "сводка после отзыва полномочий" },
  { model: "Brief", bug: "skipGap", expect: "P31_OnlyCovered", meaning: "пропуск между сводкой и хвостом" },
  { model: "Brief", bug: "planDropsBrief", expect: "P33_UseReady", meaning: "обновление плана вытеснило готовую историю" },
  { model: "Continuation", bug: "none", expect: null, meaning: "исправная модель продолжения" },
  { model: "Continuation", bug: "noDedupe", expect: "P1_OneContinuation", meaning: "билет кладётся, хотя свежий уже есть" },
  { model: "Continuation", bug: "noHoldCheck", expect: "P2_HoldHolds", meaning: "ожидание владельца не останавливает продолжение" },
  { model: "Continuation", bug: "completeRuns", expect: "P3_NoRevival", meaning: "закрытая цель считается рабочей" },
  { model: "Continuation", bug: "noWriteGuard", expect: "P4_NoUnknownWrite", meaning: "неизвестный исход записи не останавливает работу" },
  { model: "Continuation", bug: "noFreshGuard", expect: "P5_NoStaleTicket", meaning: "билет не сверяется с эпохой" },
  { model: "Continuation", bug: "noNotice", expect: "P6_NoSilentStall", meaning: "остановка из-за записи не объясняется владельцу" },
  { model: "Continuation", bug: "noGoalCheckOnTicket", expect: "P2_HoldHolds", meaning: "билет после сжатия не сверяется с состоянием цели" },
  { model: "Continuation", bug: "noDeferredWakeCancel", expect: "P17_NoDeferredWakeDuringSwitch", meaning: "старый таймер выдаёт билет после начала переключения" },
  { model: "Continuation", bug: "wakeBeforePrompt", expect: "P27_PromptFirst", meaning: "продолжение занимает первый ход до передачи запроса Pi" },
  { model: "OwnerQueue", bug: "none", expect: null, meaning: "ответ из очереди действует с момента доставки" },
  { model: "OwnerQueue", bug: "early", expect: "Delivered", meaning: "предыдущий ход получил ещё не показанный ответ" },
  { model: "OwnerQueue", bug: "sameText", expect: "Delivered", meaning: "предыдущее сообщение с тем же текстом забрало ответ из конца очереди" },
  { model: "OwnerQueue", bug: "rejectedRpc", expect: "Delivered", meaning: "отклонённый RPC-ввод разрешил поправку" },
  { model: "OwnerQueue", bug: "earlySlash", expect: "Delivered", meaning: "команда разрешила поправку до доставки" },
  { model: "OwnerQueue", bug: "rawSlash", expect: "Delivered", meaning: "после подстановки сравнили исходный текст команды" },
  { model: "OwnerQueue", bug: "lost", expect: "Delivered", meaning: "изменение договора поглотило ответ из очереди" },
  { model: "Delegation", bug: "none", expect: null, meaning: "проверенное поручение доходит до своего ввода" },
  { model: "Delegation", bug: "cancelEarly", expect: "Delivery", meaning: "возврат отправителя снимает полномочие до input" },
  { model: "Delegation", bug: "retain", expect: "Delivery", meaning: "полномочие переживает смену адресата" },
  { model: "Delegation", bug: "trustAny", expect: "Delivery", meaning: "обычный ввод получает полномочие Capri" },
  { model: "Delegation", bug: "overwrite", expect: "Delivery", meaning: "вторая отправка затёрла первую до доставки" },
  { model: "Delegation", bug: "clearOnEmpty", expect: "Delivery", meaning: "пустая очередь затёрла стартовое сообщение до доставки" },
  { model: "Delegation", bug: "dropMixed", expect: "Delivery", meaning: "поручение потеряло право из-за предыдущего обычного сообщения" },
  { model: "Agreement", bug: "none", expect: null, meaning: "исправная модель договорённости" },
  { model: "Agreement", bug: "noStrip", expect: "P7_OneCurrentAgreement", meaning: "раздел «Цель» сводки не заменяется" },
  { model: "Agreement", bug: "liveHead", expect: "P14_StableHead", meaning: "начало окна следует за каждой правкой цели" },
  { model: "Agreement", bug: "noTailCopy", expect: "P7_OneCurrentAgreement", meaning: "новая редакция не видна ни в начале, ни в конце окна" },
  { model: "Agreement", bug: "noCloseNote", expect: "P15_ClosedNoted", meaning: "закрытая цель в начале окна без пометки" },
  { model: "Agreement", bug: "ignoreRevisions", expect: "P8_NoStaleClose", meaning: "возврат договорённости не привязан к версиям" },
  { model: "Agreement", bug: "oldVerifying", expect: "P8_NoStaleClose", meaning: "пустой повтор закрывает по ранее записанному verifying" },
  { model: "Agreement", bug: "noOwnerCheck", expect: "P9_OwnerOnlyEdits", meaning: "договорённость правится в автономном прогоне" },
  { model: "Agreement", bug: "verifyOnly", expect: "P8_NoStaleClose", meaning: "текст проверки закрывает цель без возврата договорённости" },
  { model: "ModelTransfer", bug: "none", expect: null, meaning: "исправная модель передачи" },
  { model: "ModelTransfer", bug: "beforeSaved", expect: "P10_SavedBeforeSwitch", meaning: "смена модели до сохранения сжатия" },
  { model: "ModelTransfer", bug: "earlyRequest", expect: "P11_SwitchedBeforeRequest", meaning: "продолжение до применения модели" },
  { model: "ModelTransfer", bug: "doubleResume", expect: "P12_OneTransferContinuation", meaning: "повтор Pi и своё продолжение одновременно" },
  { model: "ModelTransfer", bug: "noHold", expect: "P13_TransferRespectsHold", meaning: "передача обходит удержание цели" },
  { model: "ModelTransfer", bug: "failOnCompact", expect: "P16_FailureOnlyAfterSaved", meaning: "сбой сжатия ломает ожидающую передачу" },
  { model: "ModelTransfer", bug: "noResumeAfterBreak", expect: "P22_BreakKeepsWork", meaning: "разрыв хода оставляет работу без продолжения" },
  { model: "ProviderRetry", bug: "none", expect: null, meaning: "исправная модель повтора запроса" },
  { model: "ProviderRetry", bug: "raceEsc", expect: "RetryCancellation", meaning: "отмена между выбором модели и отправкой игнорируется" },
  { model: "ProviderRetry", bug: "doubleOwner", expect: "RetryOneOwner", meaning: "продолжение доступно одновременно со штатным повтором" },
  { model: "ProviderRetry", bug: "ignoreDeadline", expect: "RetryDeadline", meaning: "просроченная попытка по-прежнему разрешена на Astra" },
  { model: "ProviderRetry", bug: "doubleSwitch", expect: "RetryOnlyOneSwitch", meaning: "в одной цепочке разрешён второй переход" },
  { model: "ProviderRetry", bug: "ignoreToolOutcome", expect: "RetryKnownToolOutcome", meaning: "повтор разрешён при неизвестном исходе инструмента" },
  { model: "Recovery", bug: "none", expect: null, meaning: "исправная модель переполнения" },
  { model: "Recovery", bug: "lengthResets", expect: "P19_LengthKeepsAttempts", meaning: "обычный обрыв по length обнуляет попытки сжатия" },
  { model: "Recovery", bug: "lengthIsSuccess", expect: "P19_LengthKeepsAttempts", meaning: "пустой обрыв по length считается успешным ходом" },
  { model: "Recovery", bug: "noPauseAfterCap", expect: "P20_RecoveryCapped", meaning: "после лимита попыток паузы нет" },
  { model: "Recovery", bug: "continueWhileRecovering", expect: "P18_NoContinueWhileRecovering", meaning: "скрытое продолжение во время восстановления" },
  { model: "Recovery", bug: "continueWhilePaused", expect: "P21_NoContinueWhilePaused", meaning: "реплика владельца снимает паузу цели без возобновления" },
  { model: "Recovery", bug: "growAfterFailure", expect: "P23_NoGrowthAfterFailure", meaning: "после остановки уходит ещё один рабочий запрос" },
  { model: "Recovery", bug: "repeatAfterCap", expect: "P24_BoundedThreshold", meaning: "неудачная сводка повторяется сверх предела" },
  { model: "Recovery", bug: "turnResets", expect: "P24_BoundedThreshold", meaning: "рабочий ответ обнуляет отказы порогового сжатия" },
  { model: "Recovery", bug: "lostGoal", expect: "P25_SameGoalOnce", meaning: "после сохранения продолжена другая цель" },
  { model: "Recovery", bug: "doubleDelivery", expect: "P25_SameGoalOnce", meaning: "Pi и расширение оба продолжают ход" },
  { model: "Recovery", bug: "silentStop", expect: "P26_VisibleStop", meaning: "остановка не объяснена владельцу" },
  { model: "PolicyRecovery", bug: "none", expect: null, meaning: "исправная модель восстановления после policy-отказа" },
  { model: "PolicyRecovery", bug: "sameModel", expect: "P35_NoActiveModelSummary", meaning: "сводка после отказа снова уходит активной модели" },
  { model: "PolicyRecovery", bug: "switchModel", expect: "P36_ActiveModelKept", meaning: "восстановление меняет активную модель" },
  { model: "PolicyRecovery", bug: "resumeChanged", expect: "P37_SameGoalOnlyResume", meaning: "возобновляется подменённая цель" },
  { model: "PolicyRecovery", bug: "resumeBeforeProjection", expect: "P38_ResumeAfterProjection", meaning: "возобновление до синхронизации документа" },
  { model: "PolicyRecovery", bug: "resumeOnFail", expect: "P39_FailureStaysPaused", meaning: "неудачная сводка снимает паузу" },
  { model: "PolicyRecovery", bug: "repeatAfterFailure", expect: "P40_BoundedAttempts", meaning: "попытка сводки повторяется сверх предела" },
  { model: "PolicyRecovery", bug: "continueWhilePaused", expect: "P41_WorkOnlyActive", meaning: "работа идёт до возобновления цели" },
  { model: "PolicyRecovery", bug: "resumeBeforeSaved", expect: "P42_OnlyAfterSaved", meaning: "возобновление до сохранения сводки" },
];

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

async function ensureJar(): Promise<void> {
  mkdirSync(CACHE, { recursive: true });
  if (!existsSync(JAR)) {
    const response = await fetch(JAR_URL);
    if (!response.ok) throw new Error(`TLC не скачан: ${response.status} ${JAR_URL}`);
    writeFileSync(JAR, Buffer.from(await response.arrayBuffer()));
  }
  const actual = sha256(JAR);
  if (actual !== JAR_SHA256) throw new Error(`Контрольная сумма ${JAR} не совпала: ${actual}`);
}

interface Outcome {
  violated: string | null;
  steps: string[];
  states: string | null;
  error: string | null;
}

/** Разбирает вывод TLC: нарушенное свойство и цепочку действий контрпримера. */
export function parseTlcOutput(output: string): Outcome {
  const violated = output.match(/Invariant (\w+) is violated/)?.[1] ?? null;
  const steps = [...output.matchAll(/^State \d+: <(\w+)/gm)].map((match) => match[1] ?? "").filter((name) => name !== "Initial");
  const states = output.match(/(\d+) distinct states found/)?.[1] ?? null;
  const clean = /No error has been found/.test(output);
  const error = violated === null && !clean ? (output.split("\n").find((line) => /error/i.test(line)) ?? "TLC завершился без итога") : null;
  return { violated, steps, states, error };
}

function check(run: Run): Outcome {
  const config = readFileSync(join(FORMAL, `${run.model}.cfg`), "utf8").replace(/Bug = "none"/, `Bug = "${run.bug}"`);
  const configPath = join(CACHE, `${run.model}-${run.bug}.cfg`);
  writeFileSync(configPath, config);
  const result = spawnSync("java", [
    "-XX:+UseParallelGC", "-jar", JAR, "-noGenerateSpecTE", "-workers", "auto",
    "-metadir", join(CACHE, "states", `${run.model}-${run.bug}`),
    "-config", configPath, join(FORMAL, `${run.model}.tla`),
  ], { encoding: "utf8", cwd: ROOT });
  if (result.error) throw new Error(`java не запустилась: ${result.error.message}`);
  return parseTlcOutput(`${result.stdout}\n${result.stderr}`);
}

async function main(): Promise<void> {
  await ensureJar();
  let failed = 0;
  for (const run of RUNS) {
    const outcome = check(run);
    const ok = outcome.error === null && outcome.violated === run.expect;
    if (!ok) failed++;
    const verdict = run.expect === null
      ? `${outcome.states ?? "?"} состояний, нарушений нет`
      : `${outcome.violated ?? "нарушения нет"}: ${outcome.steps.join(" → ")}`;
    console.log(`${ok ? "ok  " : "FAIL"} ${run.model}/${run.bug} — ${run.meaning}; ${outcome.error ?? verdict}`);
  }
  if (failed > 0) {
    console.error(`Проверка моделей не прошла: ${failed} из ${RUNS.length}.`);
    process.exit(1);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
