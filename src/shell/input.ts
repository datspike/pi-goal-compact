import { readFileSync, statSync } from "node:fs";
import { createRequire, findPackageJSON } from "node:module";
import { isAbsolute } from "node:path";
import { parseFrontmatter, parseSkillBlock, type ExtensionAPI, type ExtensionContext, type InputEvent } from "@earendil-works/pi-coding-agent";

/** Pi вызывает input до отказа занятого RPC без режима очереди. Такой ввод не должен даже сдвигать очередь. */
export function rejectedBusyRpc(event: InputEvent, ctx: ExtensionContext): boolean {
  return event.source === "rpc" && !event.streamingBehavior && !ctx.isIdle();
}

/** Pi раскрывает навык до шаблона, для аргумента навыка разделитель — именно пробел. */
export function slashWorkflow(pi: ExtensionAPI, text: string) {
  if (!text.startsWith("/")) return;
  const commands = pi.getCommands();
  const skill = /^\/(skill:[^ ]+)(?: ([\s\S]*))?$/.exec(text);
  const known = skill && commands.find(c => c.source === "skill" && c.name === skill[1]);
  if (known) return known;
  const prompt = /^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(text);
  return prompt && commands.find(c => c.source === "prompt" && c.name === prompt[1]);
}

/** У Pi нет общего ID для input и message_start. Не угадываем доставку по позиции или части строки. */
export function workflowDelivery(command: NonNullable<ReturnType<typeof slashWorkflow>>, text: string) {
  const path = command.sourceInfo.path;
  if (command.source === "skill") {
    const args = text.slice(1 + command.name.length).trim();
    return (received: string) => {
      const block = parseSkillBlock(received);
      return block?.name === command.name.slice(6) && block.location === path && (block.userMessage ?? "") === args;
    };
  }
  try {
    // Публичный SDK не экспортирует подстановку. Используем реализацию Pi,
    // не меняя отправленный текст и не дублируя синтаксис аргументов (ADR 0036).
    const manifest = findPackageJSON("@earendil-works/pi-coding-agent", import.meta.url);
    if (manifest && isAbsolute(path) && statSync(path).isFile()) {
      const { expandPromptTemplate } = createRequire(manifest)("./dist/core/prompt-templates.js");
      const { body } = parseFrontmatter(readFileSync(path, "utf8"));
      const expected = expandPromptTemplate(text, [{ name: command.name, content: body }]);
      return (received: string) => received === expected;
    }
  } catch {
    // В другой версии Pi или после удаления файла подтверждать команду нельзя.
  }
  return () => false;
}
