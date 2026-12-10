import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WORKER_CAPABILITIES, TERMINAL_CAPABILITY } from "./capabilities";
import { OPERATIONS, type OperationContext, capabilityOf } from "./operations";
import { WorkerSession } from "./session";
import {
  TERM_OPERATIONS,
  type TermAdmission,
  admissionOf,
  readAllowExecute,
  withShims,
} from "./terminal-worker";
import type { TerminalBackend } from "../terminal/backend";

const directories: string[] = [];
afterEach(() => {
  for (const one of directories.splice(0)) {
    rmSync(one, { recursive: true, force: true });
  }
});

/** 一个什么都不该被碰到的后端：被拒的请求不能走到这里。 */
function untouched(): TerminalBackend {
  return new Proxy({} as TerminalBackend, {
    get: (_target, name) => {
      if (name === "notices") return () => {};
      throw new Error(`the backend was touched: ${String(name)}`);
    },
  });
}

function context(
  options: Partial<OperationContext> & {
    admission?: TermAdmission | undefined;
  },
): OperationContext {
  return {
    service: {} as never,
    freshDiscovery: false,
    session: new WorkerSession(() => {}),
    ...(options.stateDir === undefined ? {} : { stateDir: options.stateDir }),
    ...("admission" in options
      ? { terminal: { backend: untouched, admission: options.admission } }
      : {}),
  };
}

const names = Object.keys(TERM_OPERATIONS);

describe("term.* operations", () => {
  it("are in the operation table, behind remote.terminal.v1", () => {
    expect(names.length).toBeGreaterThanOrEqual(10);
    for (const name of names) {
      expect(OPERATIONS[name]).toBeDefined();
      expect(capabilityOf(name)).toBe(TERMINAL_CAPABILITY);
    }
    expect(WORKER_CAPABILITIES).toContain(TERMINAL_CAPABILITY);
  });

  it("are refused on every operation without the host:execute grant", async () => {
    for (const name of names) {
      await expect(
        OPERATIONS[name]!.run(
          context({
            admission: { executeGranted: () => false, switchOn: () => true },
          }),
          "/",
          {},
        ),
      ).rejects.toMatchObject({ status: 403, code: "host_forbidden" });
    }
  });

  it("are refused on every operation while host.allowExecute is off", async () => {
    for (const name of names) {
      await expect(
        OPERATIONS[name]!.run(
          context({
            admission: { executeGranted: () => true, switchOn: () => false },
          }),
          "/",
          {},
        ),
      ).rejects.toMatchObject({ status: 403, code: "host_disabled" });
    }
  });

  it("read the switch afresh on each request, from the data directory", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "armadra-term-gate-"));
    directories.push(dataDir);
    const stateDir = join(dataDir, "worker-state", "device-1");
    mkdirSync(stateDir, { recursive: true });
    const settings = join(dataDir, "worker-settings.json");
    const listing = () =>
      ({
        kind: "direct",
        notices: () => {},
        getCapabilities: () => ({ persistent: false }),
        list: async () => [],
        detachAll: async () => {},
      }) as never;
    const ask = () =>
      OPERATIONS["term.list"]!.run(
        {
          service: {} as never,
          freshDiscovery: false,
          session: new WorkerSession(() => {}),
          stateDir,
          workerMode: "paired",
          terminal: { backend: listing },
        },
        "/",
        {},
      );

    // 没有设置文件：缺省关。
    await expect(ask()).rejects.toMatchObject({ code: "host_disabled" });
    writeFileSync(settings, JSON.stringify({ host: { allowExecute: false } }));
    await expect(ask()).rejects.toMatchObject({ code: "host_disabled" });
    writeFileSync(settings, JSON.stringify({ host: { allowExecute: true } }));
    await expect(ask()).resolves.toMatchObject({ sessions: [] });
    // 开关又关上：同一个 Worker 的下一个请求就被拒。
    writeFileSync(settings, JSON.stringify({ host: { allowExecute: false } }));
    await expect(ask()).rejects.toMatchObject({ code: "host_disabled" });
    expect(readAllowExecute(join(dataDir, "missing.json"))).toBe(false);
  });

  it("fail closed on an unknown or missing worker mode", async () => {
    for (const mode of [undefined, "bogus", "PAIRED", ""]) {
      for (const name of names) {
        await expect(
          OPERATIONS[name]!.run(
            {
              service: {} as never,
              freshDiscovery: false,
              session: new WorkerSession(() => {}),
              stateDir: "/data/worker-state/dev",
              workerMode: mode as never,
              terminal: { backend: untouched },
            },
            "/",
            {},
          ),
        ).rejects.toMatchObject({ status: 403, code: "host_forbidden" });
      }
    }
  });

  it("paired mode is refused when the data directory cannot be derived", async () => {
    await expect(
      OPERATIONS["term.list"]!.run(
        {
          service: {} as never,
          freshDiscovery: false,
          session: new WorkerSession(() => {}),
          stateDir: "/somewhere/else",
          workerMode: "paired",
          terminal: { backend: untouched },
        },
        "/",
        {},
      ),
    ).rejects.toMatchObject({ code: "host_disabled" });
  });

  it("ssh mode has no such gates", async () => {
    const result = await OPERATIONS["term.list"]!.run(
      {
        service: {} as never,
        freshDiscovery: false,
        session: new WorkerSession(() => {}),
        workerMode: "ssh",
        terminal: {
          backend: () =>
            ({
              kind: "direct",
              notices: () => {},
              getCapabilities: () => ({ persistent: false }),
              list: async () => [],
              detachAll: async () => {},
            }) as never,
        },
      },
      "/",
      {},
    );
    expect(result).toMatchObject({ sessions: [] });
    expect(admissionOf("ssh", undefined).switchOn()).toBe(true);
    expect(admissionOf(undefined, undefined).executeGranted()).toBe(false);
  });
});

describe("shim PATH", () => {
  it("is prepended on the host, with the host's own separator", () => {
    expect(withShims([["ARMADRA_SHIMS", "/s"]], "/usr/bin:/bin", ":")).toEqual([
      ["ARMADRA_SHIMS", "/s"],
      // portability-ok: 分隔符是被测函数的参数，用例显式传入
      ["PATH", "/s:/usr/bin:/bin"],
    ]);
    expect(
      withShims(
        [
          ["ARMADRA_SHIMS", "C:\\s"],
          ["PATH", "C:\\a"],
        ],
        undefined,
        ";",
      ),
    ).toEqual([
      ["ARMADRA_SHIMS", "C:\\s"],
      ["PATH", "C:\\s;C:\\a"],
    ]);
    expect(withShims([["A", "b"]], "/x", ":")).toEqual([["A", "b"]]);
  });
});
