import { MAX_BODY_CHARS } from "../mailbox";
import { type Args, Refused, stripControl } from "../refusals";
import { refuse } from "./send";

/** `send` 的正文与幂等键校验（从 `send.ts` 拆出，行为不变）。 */

export function readBody(args: Args): string {
  const rawBody = args.text("body");
  if (rawBody === undefined) {
    throw new Refused(400, "bad_request", "send 需要 --body <正文>。");
  }
  return checkBody(rawBody, "--body");
}

/**
 * The one set of rules a body has to pass, whichever verb collected it.
 *
 * `open-agent --task` queues an item that the same code path will write into a
 * PTY, so it answers to the same length and the same control-character rule —
 * otherwise the first task of a node's life would be the single delivery in
 * this system with limits of its own (§8.3 第 4 条).
 */
export function checkBody(raw: string, flag: string): string {
  const body = stripControl(raw);
  if (body.trim() === "") {
    throw new Refused(400, "bad_request", `${flag} 的正文是空的。`);
  }
  if ([...body].length > MAX_BODY_CHARS) {
    throw refuse(
      "BODY_TOO_LONG",
      `${flag} 的正文超过 ${MAX_BODY_CHARS} 个字符；把大产物写进文件，发路径。`,
    );
  }
  return body;
}

export function readKey(args: Args): string | undefined {
  const key = args.text("key");
  if (key === undefined) return undefined;
  if (key.length > 128 || !/^[A-Za-z0-9\-_.:]+$/.test(key)) {
    throw new Refused(
      400,
      "bad_request",
      "幂等键只能是 1–128 个 ASCII 字母、数字、-、_、. 或 :。",
    );
  }
  return key;
}
