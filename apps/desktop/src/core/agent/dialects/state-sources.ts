/**
 * 状态来源的三个通道名。放在方言目录里的叶子文件，是因为方言要引用它们，而
 * `agent/state-source.ts` 又从方言表查「哪家走哪条通道」——常量定义在后者里会成环。
 * `agent/state-source.ts` 原样转出，各处照旧从那里 import。
 */

/** A command Hook the CLI forked: `armadra-hook <provider>` over `hook.sock`. */
export const STATE_SOURCE_HOOK = "hook";
/**
 * An extension inside the CLI's own process, speaking the same HTTP on the
 * same socket. Same bearer, same node token, same terminal binding — it is the
 * in-process form of the command Hook, not a more trusted one.
 */
export const STATE_SOURCE_EXTENSION = "extension";
/**
 * Core reads a CLI's own session record (grok's `events.jsonl`) for the process
 * the node's terminal is running — no hook, no extension, no protocol of its own
 * (contract §123). A report like the others: a local file the CLI wrote, read
 * by the core itself, so a client cannot claim it.
 */
export const STATE_SOURCE_TRANSCRIPT = "transcript";
