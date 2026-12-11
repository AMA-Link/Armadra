/**
 * 配对主机是 Windows 时 `proc.*` 与根登记的行为（设计 §6.1 W4、W5 的 Windows 作业）。
 *
 * 整个文件只在 Windows 上跑：`.cmd` 包装、`PATHEXT`、8.3 短名都是 Windows 的东西，
 * 别的平台的等价用例在 `process-worker.test.ts` 与 `agent/windows-shim.test.ts`
 * （假文件系统）里。
 */
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { OPERATIONS, type OperationContext, registerRoot } from "./operations";
import { resolveProgram } from "./process-worker";
import { type RemotePush, WorkerSession } from "./session";

const directories: string[] = [];
const sessions: WorkerSession[] = [];
afterEach(async () => {
  for (const session of sessions.splice(0)) await session.dispose();
  for (const one of directories.splice(0)) {
    rmSync(one, { recursive: true, force: true });
  }
});

function scratch(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  directories.push(dir);
  return dir;
}

/** npm 6 的 `.cmd` 包装：包旁边没有 node.exe 时用 PATH 上的 node。 */
function writeNpmShim(dir: string, name: string, target: string): void {
  writeFileSync(
    join(dir, `${name}.cmd`),
    [
      '@IF EXIST "%~dp0\\node.exe" (',
      `  "%~dp0\\node.exe"  "%~dp0\\${target}" %*`,
      ") ELSE (",
      "  @SETLOCAL",
      "  @SET PATHEXT=%PATHEXT:;.JS;=;%",
      `  node  "%~dp0\\${target}" %*`,
      ")",
      "",
    ].join("\r\n"),
  );
}

describe.skipIf(process.platform !== "win32")(
  "proc.spawn on a Windows host",
  () => {
    function adapterEnvironment(): { dir: string; env: NodeJS.ProcessEnv } {
      const dir = scratch("armadra-w8-shim-");
      writeFileSync(
        join(dir, "fake-acp.js"),
        'process.stdin.on("data",(d)=>process.stdout.write("echo:"+d));',
      );
      writeNpmShim(dir, "fake-acp", "fake-acp.js");
      return {
        dir,
        env: {
          ...process.env,
          PATH: [dir, dirname(process.execPath), process.env.PATH ?? ""].join(
            delimiter,
          ),
        },
      };
    }

    it("resolves an npm .cmd adapter to the node script behind it", () => {
      const { dir, env } = adapterEnvironment();
      const resolved = resolveProgram("fake-acp", env);
      expect(resolved.program.toLowerCase()).toMatch(/node(\.exe)?$/u);
      expect(resolved.args[0]?.toLowerCase()).toBe(
        join(dir, "fake-acp.js").toLowerCase(),
      );
    });

    it("runs that adapter through proc.spawn and carries its stdout back", async () => {
      const { env } = adapterEnvironment();
      const pushed: RemotePush[] = [];
      const session = new WorkerSession((event) => pushed.push(event));
      sessions.push(session);
      const context: OperationContext = {
        service: {} as never,
        freshDiscovery: false,
        session,
        process: {
          admission: { executeGranted: () => true, switchOn: () => true },
          environment: env,
        },
      };
      const run = (name: string, args: Record<string, unknown>) =>
        OPERATIONS[name]!.run(context, tmpdir(), args);
      await run("proc.spawn", { procId: "cmd", program: "fake-acp" });
      await run("proc.stdin", {
        procId: "cmd",
        data: Buffer.from("hello").toString("base64"),
      });
      const deadline = Date.now() + 15_000;
      const output = (): string =>
        Buffer.concat(
          pushed
            .filter(
              (event) => event.type === "proc.stdout" && event.procId === "cmd",
            )
            .map((event) => Buffer.from(event.data as string, "base64")),
        ).toString("utf8");
      while (!output().includes("echo:hello")) {
        if (Date.now() > deadline) throw new Error("no echo from the adapter");
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      await run("proc.kill", { procId: "cmd" });
    });
  },
);

describe.skipIf(process.platform !== "win32")(
  "root registration on a Windows host",
  () => {
    it("answers the long, canonical path for a short-name or trailing-slash root", async () => {
      // runner 的临时目录常以 8.3 短名（`RUNNER~1`）给出。
      const base = scratch("armadra-w8-root-");
      const nested = join(base, "a long folder name");
      mkdirSync(nested);
      const viaShort = await registerRoot(`${nested}\\`);
      expect(viaShort.root).toBe(realpathSync.native(nested));
      expect(viaShort.root).not.toMatch(/~\d/u);
      expect(viaShort.root.endsWith("\\")).toBe(false);
      const viaSlashes = await registerRoot(nested.replaceAll("\\", "/"));
      expect(viaSlashes.root).toBe(viaShort.root);
    });

    it("refuses a relative path and a missing directory", async () => {
      await expect(registerRoot("relative\\dir")).rejects.toMatchObject({
        status: 400,
      });
      await expect(
        registerRoot(join(scratch("armadra-w8-gone-"), "nope")),
      ).rejects.toMatchObject({ status: 400 });
    });
  },
);
