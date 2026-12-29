import type { ExtensionContext, InputEvent } from "@earendil-works/pi-coding-agent";

/** Pi вызывает input до отказа занятого RPC без режима очереди. Такой ввод не должен даже сдвигать очередь. */
export function rejectedBusyRpc(event: InputEvent, ctx: ExtensionContext): boolean {
  return event.source === "rpc" && !event.streamingBehavior && !ctx.isIdle();
}
