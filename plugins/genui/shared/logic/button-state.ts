import type { Action } from "../core/types";

/**
 * Whether a Button can still be pressed once its block has replied.
 *
 * - "open": nothing was sent from this block yet, or the button sends nothing
 *   (it only opens a link, copies, queues or sets state).
 * - "chosen": this button's Send is the reply that went out.
 * - "locked": another Send from the same block went out (or the block was
 *   superseded), so this one would answer a question that's already answered.
 */
export type ButtonSendState = "open" | "chosen" | "locked";

export function buttonSendState(
  actions: readonly Action[],
  answer: string | null,
  superseded = false,
): ButtonSendState {
  const sends = actions.flatMap((action) => (action.type === "send" ? [action.text] : []));
  if (sends.length === 0) return "open";
  if (answer !== null && sends.includes(answer)) return "chosen";
  if (answer !== null || superseded) return "locked";
  return "open";
}
