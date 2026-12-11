/**
 * The SSH and remote-execution domain's one assembly point.
 *
 * It owns two things that only exist together: the `ssh` a terminal runs, and
 * the `ssh` a remote Worker runs. They share the host registry, the host-key
 * file, the askpass helper and the prompt registry, so splitting them into two
 * `install`s would mean two copies of each or a fifth thing to thread between
 * them.
 *
 * Nine routes are claimed here:
 *
 *   * `POST /api/ssh/hosts/{id}/test` — reachability;
 *   * `POST /api/ssh/hosts/{id}/worker/test` — reachability *and* handshake;
 *   * `POST /api/ssh/hosts/{id}/host-keys/scan` — scan and show;
 *   * `POST|DELETE /api/ssh/hosts/{id}/host-keys` — trust and forget;
 *   * `GET /api/ssh/prompts` — what is still waiting;
 *   * `POST|DELETE /api/ssh/hosts/{id}/prompts/{promptId}` — answer, cancel;
 *   * `POST /api/execution-hosts/{id}/validate` — the settings page's button.
 *
 * `POST /api/execution-hosts/{id}/resync` is the settings domain's route; the
 * reconnect and the injection re-sync it needs are registered from here
 * through {@link setFleetHooks} (contract §21.2).
 *
 * What is **not** claimed, and why, is as much a part of this file:
 *
 *   * `/api/ssh/askpass/prompts` and `…/{id}` stay 501. The helper reaches
 *     this core over a 0600 unix socket of its own (`terminal/ssh/askpass.ts`),
 *     so the prompt-opening endpoint is not on the general HTTP surface at
 *     all. Nothing else ever called those paths.
 *
 * It also registers the {@link setRemoteCaller} every workspace-scoped domain
 * reaches its execution host through. `POST /api/workspaces/remote` and
 * `PATCH …/execution-host` belong to the workspace domain; they prove a root
 * through that same caller before a row may name it.
 */

import { VERSION } from "../instance";
import { installCheckoutRoutes } from "./checkout-routes";
import { HostCheckouts } from "./host-checkouts";
import { coreError } from "../http/errors";
import { requestIdentity } from "../identity/gate";
import type { CoreContext } from "../main";
import { settingsDomain } from "../settings";
import { getExecutionHost } from "../settings/execution-hosts";
import {
  parseHosts,
  type SshHost,
  type SshWorker,
} from "../settings/ssh-hosts";
import { AskpassService } from "../terminal/ssh/askpass";
import {
  answerPrompt,
  asError,
  cancelPrompt,
  forgetHostKeys,
  listPrompts,
  scanHostKeys,
  testHost,
  testWorker,
  trustHostKey,
  type SshRouteDeps,
} from "../terminal/ssh/routes";
import {
  probeHost,
  validateExecutionHost,
  ValidationRefused,
} from "./validate";
import {
  type RemoteChannel,
  remoteConnected,
  remoteDisconnected,
  remotePushed,
  executeRemote,
  listenRemote,
  setLanguageCaller,
  setRemoteCaller,
} from "./execute";
import { LANGUAGE_CAPABILITY } from "./language";
import { remoteResources } from "../resources/remote";
import { missingCapability } from "./handshake";
import { capabilityOf } from "./operations";
import { RemoteWorker, RemoteWorkers, unsupported } from "./worker";
import { registerCapability } from "../schedule/capabilities";
import { SourcesStore } from "../sources/store";
import { sourceLinkClient } from "../sources";
import {
  LINK_CAPABILITY,
  LINK_MAX_PAYLOAD_BYTES,
  LINK_PATH,
  LINK_STATE_PATH,
  WorkerLinkHost,
} from "./link-host";
import {
  ExecutionLinks,
  type PairedMachines,
  pairable,
  pairedMachines,
  setPairedMachines,
} from "./machines";
import { PairedTransport } from "./paired-transport";
import { RemoteIntegration, nodeHostOfNode } from "./integration";
import { setFleetHooks, workerFleet } from "./fleet";
import { setCaptureHosts } from "../handoff/remote-capture";
import { LANGUAGE_IDLE_CHECK_MS, LanguageIdle } from "./language-idle";

/**
 * Substitutes argv[0] of every `ssh` this domain starts.
 *
 * The same variable the Rust Runtime reads, so a person who reaches their
 * hosts through a wrapper — and the integration tests, which reach a temporary
 * sshd — configure both implementations the same way.
 */
export const LAUNCHER_OVERRIDE = "ARMADRA_REMOTE_WORKER_LAUNCHER";

export interface RemoteDomain {
  readonly askpass: AskpassService;
  readonly workers: RemoteWorkers;
  /** 每台主机的语言连接（`worker --stdio --language-link`），按需建立。 */
  readonly languageLinks: RemoteWorkers;
  /** 画布 SSH 终端的远端注入与 Hook 中继。 */
  readonly integration: RemoteIntegration;
  /** The registry read fresh, so a settings edit is visible immediately. */
  readonly host: (hostId: string) => SshHost | undefined;
  /** {@link LAUNCHER_OVERRIDE}, when set: argv[0] of every non-TTY `ssh`. */
  readonly launcher?: string;
  stop(): Promise<void>;
}

let assembled: RemoteDomain | undefined;

/**
 * The remote domain of the running core.
 *
 * A module-level handle for the same reason `settingsDomain()` is one: the
 * terminal domain needs the askpass service and the host registry to decorate
 * an SSH terminal, and threading a fifth thing through `CoreContext` would put
 * it in every domain's signature to serve one. It is `undefined` until
 * `install` runs, which is exactly the window in which no terminal exists.
 *
 * `main`'s `DOMAINS` therefore installs this **before** the terminal domain.
 */
export function remoteDomain(): RemoteDomain | undefined {
  return assembled;
}

export function install(context: CoreContext): RemoteDomain {
  const launcher = accepted(process.env[LAUNCHER_OVERRIDE]);
  const askpass = new AskpassService({
    dataDir: context.dataDir,
    // A prompt is broadcast rather than answered: the secret belongs to a
    // person, and the text is already redacted by the time it gets here. There
    // is no workspace on an `ssh` child, so it goes to every workspace stream
    // — which is what the Rust `EventHub::publish_all` does with it too.
    onPrompt: (prompt) => {
      context.bus.emit("workspace.event", {
        workspaceId: "",
        // Spread into a plain record: the bus carries the payload as an opaque
        // JSON object, and a readonly interface is not one by assignment.
        event: { type: "ssh.prompt", prompt: { ...prompt } },
      });
      context.log.info("ssh is asking for a secret", {
        hostId: prompt.hostId,
        kind: prompt.kind,
      });
    },
  });

  const host = (hostId: string): SshHost | undefined => {
    const settings = settingsDomain();
    if (settings === undefined) return undefined;
    return parseHosts(settings.settings.snapshot()).find(
      (entry) => entry.id === hostId,
    );
  };

  // 每台主机两条连接：控制连接（文件、Git、资源、监听）与语言连接。两者的推送
  // 与起落都交给同一个事件口，各域按 `channel` 取自己的那部分。
  const hostStatus = (hostId: string, online: boolean): void => {
    // 工作空间无关的广播（契约 §144）：节点头据此刷新机器标识。
    context.bus.emit("workspace.event", {
      workspaceId: "",
      event: {
        type: "host.status",
        hostId,
        online,
        outdated: workerFleet().status(hostId)?.outdated === true,
      },
    });
  };
  const callbacks = (channel: RemoteChannel, hostId: string) => ({
    onEvent: (event: unknown) => remotePushed(hostId, channel, event),
    // 舰队只看控制连接：语言连接是同一台主机上的第二个 Worker 进程，
    // 版本相同，能力表却是另一张。
    ...(channel === "control"
      ? {
          onHandshake: (probe: {
            runtimeVersion: string;
            capabilities: Iterable<string>;
            platform: string;
            architecture: string;
          }) =>
            workerFleet().handshake(hostId, {
              runtimeVersion: probe.runtimeVersion,
              capabilities: probe.capabilities,
              platform: probe.platform,
              architecture: probe.architecture,
            }),
        }
      : {}),
    onConnected: () => {
      remoteConnected(hostId, channel);
      if (channel === "control") hostStatus(hostId, true);
    },
    onDisconnected: () => {
      if (channel === "control") workerFleet().disconnected(hostId);
      remoteDisconnected(hostId, channel);
      if (channel === "control") hostStatus(hostId, false);
    },
  });
  const make =
    (channel: RemoteChannel) =>
    (entry: SshHost, worker: SshWorker): RemoteWorker =>
      new RemoteWorker({
        dataDir: context.dataDir,
        host: entry,
        worker,
        askpass,
        version: VERSION,
        ...(launcher === undefined ? {} : { launcher }),
        languageLink: channel === "language",
        ...callbacks(channel, entry.id),
      });

  // 机器登记（迁移 0082）：配对电脑开为执行主机，id 是 `p-<sourceId>`。
  const links = new ExecutionLinks(context.db.database);
  const sourceRows = new SourcesStore(context.db.database);
  const paired: PairedMachines = {
    list: () =>
      links.list().flatMap((machine) => {
        const source = sourceRows.get(machine.sourceId);
        return source === undefined ? [] : [{ ...machine, name: source.label }];
      }),
  };
  setPairedMachines(paired);
  const makePaired =
    (channel: RemoteChannel) =>
    (hostId: string): RemoteWorker | undefined => {
      const machine = paired
        .list()
        .find((entry) => entry.hostId === hostId && entry.enabled);
      if (machine === undefined) return undefined;
      return new RemoteWorker({
        dataDir: context.dataDir,
        host: { id: hostId, name: machine.name },
        version: VERSION,
        transport: new PairedTransport(
          machine.sourceId,
          machine.name,
          sourceLinkClient,
        ),
        languageLink: channel === "language",
        ...callbacks(channel, hostId),
      });
    };
  const workers = new RemoteWorkers(make("control"), makePaired("control"));
  const languageLinks = new RemoteWorkers(
    make("language"),
    makePaired("language"),
  );

  const deps: SshRouteDeps = {
    dataDir: context.dataDir,
    askpass,
    host,
    probe: async (entry) => await probeHost(context.dataDir, entry, launcher),
    workerTest: async (entry) => {
      // The askpass socket has to exist before an `ssh` child is told to use
      // it, and nothing else in this path starts it.
      await askpass.start();
      return await workers.get(entry, entry.id).probe();
    },
  };

  const { router } = context.server;
  const answered =
    <T extends unknown[]>(
      handler: (...args: T) => Promise<unknown> | unknown,
    ) =>
    async (...args: T) => {
      try {
        return (await handler(...args)) as never;
      } catch (failure) {
        return asError(failure) as never;
      }
    };

  router.handle(
    "POST",
    "/api/ssh/hosts/{hostId}/test",
    answered((match) => testHost(deps, match.params.hostId ?? "")),
  );
  router.handle(
    "POST",
    "/api/ssh/hosts/{hostId}/worker/test",
    answered((match) => testWorker(deps, match.params.hostId ?? "")),
  );
  router.handle(
    "POST",
    "/api/ssh/hosts/{hostId}/host-keys/scan",
    answered((match) => scanHostKeys(deps, match.params.hostId ?? "")),
  );
  router.handle(
    "POST",
    "/api/ssh/hosts/{hostId}/host-keys",
    answered((match, request) =>
      trustHostKey(deps, match.params.hostId ?? "", request),
    ),
  );
  router.handle(
    "DELETE",
    "/api/ssh/hosts/{hostId}/host-keys",
    answered((match) => forgetHostKeys(deps, match.params.hostId ?? "")),
  );
  router.handle(
    "GET",
    "/api/ssh/prompts",
    answered(() => listPrompts(deps)),
  );
  router.handle(
    "POST",
    "/api/ssh/hosts/{hostId}/prompts/{promptId}",
    answered((match, request) =>
      answerPrompt(
        deps,
        match.params.hostId ?? "",
        match.params.promptId ?? "",
        request,
      ),
    ),
  );
  router.handle(
    "DELETE",
    "/api/ssh/hosts/{hostId}/prompts/{promptId}",
    answered((match) => cancelPrompt(deps, match.params.promptId ?? "")),
  );

  router.handle(
    "POST",
    "/api/execution-hosts/{hostId}/validate",
    async (match) => {
      const hostId = match.params.hostId ?? "";
      try {
        await askpass.start();
        const result = await validateExecutionHost(hostId, {
          dataDir: context.dataDir,
          host: host(hostId),
          worker: (entry) => workers.get(entry, entry.id),
          ...(launcher === undefined ? {} : { launcher }),
        });
        // 健康记录（契约 §21.3）：成功的验证经握手记下；没过的在这里记一笔。
        // 没配 Worker 的主机不算失败——它本来就只跑终端。
        if (!result.workerOk && result.reason !== "noWorkerConfigured") {
          workerFleet().failed(hostId, result.reason ?? "handshakeRefused");
        }
        return { status: 200, body: result };
      } catch (failure) {
        if (failure instanceof ValidationRefused) {
          return coreError(failure.status, failure.code, failure.message);
        }
        return asError(failure);
      }
    },
  );

  /* ------------------------- 被控端：/api/worker/link ------------------------- */

  const settingsNow = () => settingsDomain()?.settings;
  const linkHost = new WorkerLinkHost({
    allowed: () => settingsNow()?.get("host.allowExecute") === true,
    dataDir: context.dataDir,
  });
  const offSettings = settingsNow()?.onChange(() => {
    if (!linkHost.enabled) linkHost.closeAll();
  });
  const unregisterCapability = registerCapability(LINK_CAPABILITY);
  router.handle("GET", LINK_PATH, () =>
    coreError(426, "upgrade_required", "这条路径只接 WebSocket 升级"),
  );
  router.handle("GET", LINK_STATE_PATH, () => {
    const refused = linkHost.identityRefusal(requestIdentity());
    if (refused !== undefined) {
      return coreError(403, refused, "只有 owner 的配对设备能查询被控状态");
    }
    return {
      status: 200,
      body: { enabled: linkHost.enabled, capability: LINK_CAPABILITY },
    };
  });
  context.server.stream(
    LINK_PATH,
    (socket, _params, request) => linkHost.attach(socket, request),
    (_params, request) => linkHost.admit(request),
    { maxPayload: LINK_MAX_PAYLOAD_BYTES },
  );

  /* -------------------------- 控制端：机器登记 API -------------------------- */

  const bound = (hostId: string): number => {
    const row = context.db.database
      .prepare(
        "SELECT COUNT(*) AS n FROM workspaces WHERE execution_host_id = ?",
      )
      .get(hostId) as { n: number } | undefined;
    return row?.n ?? 0;
  };
  const pairedRow = (hostId: string) =>
    paired.list().find((entry) => entry.hostId === hostId);
  /** 机器列表里的那一行（与 `GET /api/execution-hosts/{id}` 同一份）。 */
  const rowOf = (hostId: string): unknown => {
    const settings = settingsNow();
    if (settings === undefined) return { executionHostId: hostId };
    return (
      getExecutionHost(
        {
          settings,
          workspaceCounts: () => new Map([[hostId, bound(hostId)]]),
        },
        hostId,
      ).body ?? { executionHostId: hostId }
    );
  };
  const publish = (hostId: string): void => {
    const online = workerFleet().status(hostId)?.connected === true;
    hostStatus(hostId, online);
  };
  installCheckoutRoutes(context);
  router.handle("POST", "/api/execution-hosts/paired", (_match, request) => {
    let body: unknown;
    try {
      body = request.json();
    } catch {
      return coreError(400, "bad_request", "请求体不是 JSON");
    }
    const sourceId = (body as { sourceId?: unknown } | null)?.sourceId;
    if (typeof sourceId !== "string") {
      return coreError(400, "bad_request", "缺 sourceId");
    }
    const source = sourceRows.get(sourceId);
    if (source === undefined) {
      return coreError(404, "not_found", "没有这个源");
    }
    if (!pairable(source)) {
      return coreError(409, "not_pairable", "只有我自己的配对电脑能当执行主机");
    }
    const machine = links.enable(sourceId);
    publish(machine.hostId);
    return {
      status: 200,
      body: rowOf(machine.hostId),
    };
  });
  router.handle(
    "PATCH",
    "/api/execution-hosts/paired/{hostId}",
    (match, request) => {
      const hostId = match.params.hostId ?? "";
      let body: unknown;
      try {
        body = request.json();
      } catch {
        return coreError(400, "bad_request", "请求体不是 JSON");
      }
      const enabled = (body as { enabled?: unknown } | null)?.enabled;
      if (typeof enabled !== "boolean") {
        return coreError(400, "bad_request", "缺 enabled");
      }
      if (!enabled && bound(hostId) > 0) {
        return coreError(
          409,
          "conflict",
          "还有工作空间在这台电脑上运行，先把它们移走",
        );
      }
      const updated = links.setEnabled(hostId, enabled);
      if (updated === undefined) {
        return coreError(404, "not_found", "没有这台机器");
      }
      if (!enabled) {
        workers.forget(hostId);
        languageLinks.forget(hostId);
      }
      publish(hostId);
      return { status: 200, body: rowOf(hostId) };
    },
  );
  router.handle("DELETE", "/api/execution-hosts/paired/{hostId}", (match) => {
    const hostId = match.params.hostId ?? "";
    if (pairedRow(hostId) === undefined) {
      return coreError(404, "not_found", "没有这台机器");
    }
    if (bound(hostId) > 0) {
      return coreError(
        409,
        "conflict",
        "还有工作空间在这台电脑上运行，先把它们移走",
      );
    }
    workers.forget(hostId);
    languageLinks.forget(hostId);
    links.remove(hostId);
    new HostCheckouts(context.db.database).removeHost(hostId);
    workerFleet().forget(hostId);
    hostStatus(hostId, false);
    return { status: 200, body: {} };
  });

  const call: Parameters<typeof setRemoteCaller>[0] = async (
    hostId,
    operation,
    payload,
    replay,
  ) => {
    const entry = host(hostId);
    const worker = workers.get(entry, hostId);
    // The askpass socket has to exist before an `ssh` child is told to use it.
    await askpass.start();
    const capability = capabilityOf(operation);
    // Only a Worker that has already said what it offers can be refused here;
    // before the first handshake the request itself opens the connection.
    if (capability !== undefined && worker.capability(capability) === false) {
      throw unsupported(missingCapability(entry?.name ?? hostId, capability));
    }
    return await worker.request(operation, payload, replay);
  };
  setRemoteCaller(call);
  // SSH 会话与远端进程树按连接端口对上；设置里写了端口就按它筛。
  remoteResources.setHostPort((hostId) => host(hostId)?.port);
  // 资源读取只问已经连着的语言连接，不为它新建一条。
  remoteResources.setLanguageLive((hostId) => {
    try {
      return (
        languageLinks
          .get(host(hostId), hostId)
          .capability(LANGUAGE_CAPABILITY) === true
      );
    } catch {
      return false;
    }
  });

  // 长时间没有语言会话的主机，关掉那条闲置的语言连接；下一次开会话时按需重连。
  const idle = new LanguageIdle({
    live: () => languageLinks.live().map(([hostId]) => hostId),
    sessions: async (hostId) => {
      const [, link] =
        languageLinks.live().find(([candidate]) => candidate === hostId) ?? [];
      if (link === undefined) throw new Error("the link is gone");
      const answer = (await link.request(
        "language.activity",
        { root: "/", args: {} },
        true,
      )) as { sessions?: unknown };
      return typeof answer.sessions === "number" ? answer.sessions : 1;
    },
    close: (hostId) => {
      context.log.info("closing an idle language link", { hostId });
      languageLinks
        .live()
        .find(([candidate]) => candidate === hostId)?.[1]
        .close();
    },
  });
  const idleTimer = setInterval(() => {
    void idle.check();
  }, LANGUAGE_IDLE_CHECK_MS);
  idleTimer.unref?.();

  const callLanguage: Parameters<typeof setLanguageCaller>[0] = async (
    hostId,
    action,
    payload,
    replay,
  ) => {
    const entry = host(hostId);
    const link = languageLinks.get(entry, hostId);
    idle.touch(hostId);
    await askpass.start();
    if (link.capability(LANGUAGE_CAPABILITY) === false) {
      throw unsupported(
        missingCapability(entry?.name ?? hostId, LANGUAGE_CAPABILITY),
      );
    }
    return await link.request(action, payload, replay);
  };
  setLanguageCaller(callLanguage);

  const integration = new RemoteIntegration({
    dataDir: context.dataDir,
    version: VERSION,
    call: async (hostId, operation, args) =>
      await executeRemote(hostId, operation, "/", args),
    capability: (hostId, capability) => {
      try {
        return workers.get(host(hostId), hostId).capability(capability);
      } catch {
        return undefined;
      }
    },
    nodeHost: (nodeId) => nodeHostOfNode(context.db.database, nodeId),
    log: (message, fields) => context.log.warn(message, fields),
  });
  const unlisten = listenRemote(integration);

  // Worker 舰队（契约 §21.2）：执行主机行的 `worker` 与集成状态的
  // `outdatedHosts` 由设置域与 Hook 域读；「重新同步」要这里的连接与注入。
  const fleetHooks: Parameters<typeof setFleetHooks>[0] = {
    resync: async (hostId) => {
      const entry = host(hostId);
      // 没配置、没配 Worker：照 `workers.get` 的 501 答，不新建任何东西。
      workers.get(entry, hostId);
      await askpass.start();
      // 丢掉旧连接（连同它的握手结果），重新握手：刚升级的 Worker 在这里报新
      // 版本与能力。
      workers.forget(hostId);
      await workers.get(entry, hostId).probe();
      await integration.resync(hostId);
    },
    integrationOutdated: () => integration.outdatedWorkers(),
    hostName: (hostId) => host(hostId)?.name,
  };
  setFleetHooks(fleetHooks);
  // 跨执行主机交接（契约 §21.1）认的是同一份执行主机登记。
  setCaptureHosts(host);

  const domain: RemoteDomain = {
    askpass,
    workers,
    languageLinks,
    integration,
    host,
    ...(launcher === undefined ? {} : { launcher }),
    stop: async () => {
      clearInterval(idleTimer);
      unlisten();
      offSettings?.();
      unregisterCapability();
      linkHost.closeAll();
      if (pairedMachines() === paired) setPairedMachines(undefined);
      integration.stop();
      const currentHooks = setFleetHooks(undefined);
      if (currentHooks !== fleetHooks) setFleetHooks(currentHooks);
      const currentHosts = setCaptureHosts(undefined);
      if (currentHosts !== host) setCaptureHosts(currentHosts);
      if (assembled === domain) assembled = undefined;
      const current = setRemoteCaller(undefined);
      if (current !== call) setRemoteCaller(current);
      const currentLanguage = setLanguageCaller(undefined);
      if (currentLanguage !== callLanguage) setLanguageCaller(currentLanguage);
      languageLinks.closeAll();
      workers.closeAll();
      await askpass.stop();
    },
  };
  assembled = domain;
  return domain;
}

/**
 * Only an absolute path with no whitespace replaces the program: a bare name
 * would resolve through `PATH`, and an argument smuggled through a space would
 * become part of the command line rather than part of the program name. The
 * same rule `known-hosts` applies to its own override.
 */
function accepted(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  return value.startsWith("/") && !/\s/u.test(value) ? value : undefined;
}

export { SshBackend } from "../terminal/ssh/backend";
export type { SshTerminalSpec } from "../terminal/ssh/backend";
