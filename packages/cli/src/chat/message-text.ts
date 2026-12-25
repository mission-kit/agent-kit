import { stripVTControlCharacters } from "node:util";
import { findGateSentinel, type GateSentinel } from "../plan-loop/hitl-relay.js";

/** Largest message text, in UTF-8 bytes. */
export const CHAT_TEXT_MAX_BYTES = 8 * 1024;

const LINE_BREAKS = /\r\n|[\r\v\f\u0085\u2028\u2029]/g;
/** Every control character except line feed and tab. */
const CONTROLS = /[^\P{Cc}\n\t]/gu;
/** Characters that hide or reorder text. The joiners U+200C and U+200D stay: scripts and emoji need them. */
const HIDDEN = /(?![\u200c\u200d])\p{Cf}/gu;

/** Text that is safe to print: no ANSI sequence, control character or hidden character. */
export function cleanChatText(text: string): string {
  return stripVTControlCharacters(text)
    .replace(LINE_BREAKS, "\n")
    .replace(CONTROLS, "")
    .replace(HIDDEN, "")
    .replace(/\p{Cs}/gu, "\ufffd");
}

/**
 * The gate sentinel a message carries, or null. The driver note's rule, applied to the text as
 * given and to the text as a reader sees it: a control or hidden character must not split the
 * word, and a wide space counts as a space.
 */
export function chatGateSentinel(text: string): GateSentinel | null {
  const seen = cleanChatText(text)
    .replace(/\p{Cf}/gu, "")
    .replace(/\p{Zs}/gu, " ");
  return findGateSentinel(text) ?? findGateSentinel(seen);
}
