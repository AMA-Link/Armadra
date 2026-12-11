import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { AgentInfo, Workspace } from "@armadra/shared";

/** 目录表在 A1 里是空的：用例自己给几条，别处不受影响。 */
const entries = vi.hoisted(() => ({
  floor: { "acp:old": "0.5.0" } as Record<string, string>,
  installable: new Set<string>(["acp:old", "acp:ready"]),
}));
vi.mock("@armadra/shared", async (importOriginal) => {
  const original = await importOriginal<typeof import("@armadra/shared")>();
  return {
    ...original,
    catalogAgent: (id: string) =>
      id.startsWith("acp:")
        ? {
            id,
            cli: entries.floor[id] ? { floor: entries.floor[id] } : {},
            docs: { install: `https://example.test/${id.slice(4)}` },
            install: [{ kind: "npm", package: "pkg" }, { kind: "detect" }],
          }
        : undefined,
    installSourceFor: (id: string) =>
      entries.installable.has(id) ? { kind: "npm", package: "pkg" } : null,
  };
});

const mock = vi.hoisted(() => ({
  agents: vi.fn(),
  integration: vi.fn(),
  settings: vi.fn(),
  updateSettings: vi.fn(),
  installStatus: vi.fn(),
  openExternal: vi.fn(),
}));

vi.mock("@/api/client", async () => {
  const request = await import("@/api/request");
  return {
    ...request,
    localRuntimeApi: {
      agents: () => mock.agents(),
      amaCredentials: vi.fn(),
      agentIntegration: (id: string) => mock.integration(id),
      acpAdapterInstall: (id: string, target: string) =>
        mock.installStatus(id, target),
      installAcpAdapter: vi.fn(),
      settings: () => mock.settings(),
      updateSettings: (patch: unknown) => mock.updateSettings(patch),
    },
  };
});
vi.mock("@/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform")>()),
  openExternal: (url: string) => mock.openExternal(url),
}));

import { installDomPolyfills, TestProviders } from "@/app/test-harness";
import { usePreferencesStore } from "@/app/preferences-store";
import { translate } from "@/i18n";
import { useCanvasStore } from "@/store/canvas-store";
import { AgentsPage } from "./AgentsPage";
import { agentState, catalogOutdated, loginRequiredOf } from "./agent-state";

installDomPolyfills();
afterEach(cleanup);

const zh = (key: string) => translate("zh-CN", key);

const claude: AgentInfo = {
  id: "claude",
  label: "Claude Code",
  color: "#d97757",
  launchCmd: "claude",
  promptMode: "argv",
  args: [],
  capabilities: ["hooks"],
  resolvedPath: "/usr/local/bin/claude",
  installed: true,
  clientRevision: 3,
};

const catalog = (id: string, extra: Partial<AgentInfo> = {}): AgentInfo => ({
  id: id as AgentInfo["id"],
  label: id.slice(4).toUpperCase(),
  color: "#5b5bd6",
  launchCmd: id.slice(4),
  promptMode: "argv",
  args: [],
  capabilities: [],
  resolvedPath: `/usr/local/bin/${id.slice(4)}`,
  installed: true,
  kind: "catalog",
  stage: "verified",
  probe: {
    agentId: id,
    launchCmd: id.slice(4),
    version: "1.2.0",
    status: "ok",
    probedAt: "2026-12-11T00:00:00Z",
  },
  ...extra,
});

const ok = (agentId: string) => ({
  agentId,
  mode: "canvas",
  hook: { installed: true, revision: 4 },
  skill: { installed: true, revision: 12 },
  legacy: { found: [] },
  revision: 4,
  canvasAgents: { terminal: "available", acp: "available", reasons: [] },
});

function view(subpage: string | null = null) {
  usePreferencesStore.setState({ settingsSubpage: subpage });
  return render(
    <TestProviders>
      <AgentsPage />
    </TestProviders>,
  );
}

beforeEach(() => {
  window.localStorage.clear();
  usePreferencesStore.setState({
    locale: "zh-CN",
    agentModes: {},
    launchOverrides: {},
  });
  mock.agents.mockReset().mockResolvedValue([claude]);
  mock.integration.mockReset().mockImplementation(async (id: string) => ok(id));
  mock.settings.mockReset().mockResolvedValue({});
  mock.updateSettings.mockReset().mockResolvedValue({});
  mock.openExternal.mockReset();
  mock.installStatus
    .mockReset()
    .mockImplementation(async (agentId: string, target: string) => ({
      agentId,
      target,
      state: "idle",
      package: "pkg",
      output: [],
    }));
});

describe("目录 Agent 在设置 › Agent 的列表里", () => {
  it("目录为空：没有分组行、没有版本列，和以前一样", async () => {
    const { container } = view();
    await screen.findByText("Claude Code");
    expect(
      container.querySelector('[data-slot="agents-catalog-group"]'),
    ).toBeNull();
    expect(screen.queryByText(zh("agents.col.version"))).toBeNull();
  });

  it("内置在前，分组行之后是目录行；四种状态各一个胶囊", async () => {
    mock.agents.mockResolvedValue([
      claude,
      catalog("acp:ready"),
      catalog("acp:missing", { installed: false, resolvedPath: null }),
      catalog("acp:old", {
        probe: { ...catalog("acp:old").probe!, version: "0.1.0" },
      }),
      catalog("acp:login"),
      catalog("acp:prev", { stage: "preview" }),
    ]);
    mock.settings.mockResolvedValue({
      agents: { probes: { "acp:login": { auth: { required: true } } } },
    });
    const { container } = view();
    await waitFor(() =>
      expect(container.querySelectorAll("[data-agent-state]")).toHaveLength(6),
    );
    await waitFor(() =>
      expect(
        container
          .querySelector('[data-agent-id="acp:login"] [data-agent-state]')
          ?.getAttribute("data-agent-state"),
      ).toBe("loginNeeded"),
    );
    const state = (id: string) =>
      container
        .querySelector(`[data-agent-id="${id}"] [data-agent-state]`)
        ?.getAttribute("data-agent-state");
    expect(state("claude")).toBe("ready");
    expect(state("acp:ready")).toBe("ready");
    expect(state("acp:missing")).toBe("installNeeded");
    expect(state("acp:old")).toBe("updateNeeded");
    expect(state("acp:prev")).toBe("preview");
    // 次序：内置、分组行、目录行。
    const order = [
      ...container.querySelectorAll(
        "[data-agent-id], [data-slot=agents-catalog-group]",
      ),
    ].map(
      (node) =>
        node.getAttribute("data-agent-id") ?? node.getAttribute("data-slot"),
    );
    expect(order.slice(0, 3)).toEqual([
      "claude",
      "agents-catalog-group",
      "acp:ready",
    ]);
    expect(screen.getByText(zh("agents.col.version"))).toBeTruthy();
    expect(screen.getByText(zh("agents.state.loginNeeded"))).toBeTruthy();
    expect(screen.getByText(zh("agents.state.preview"))).toBeTruthy();
  });

  it("行尾：有代装来源的更新 / 安装，没有的给指向安装页的外链按钮", async () => {
    mock.agents.mockResolvedValue([
      catalog("acp:missing", { installed: false, resolvedPath: null }),
      catalog("acp:old", {
        probe: { ...catalog("acp:old").probe!, version: "0.1.0" },
      }),
    ]);
    view();
    expect(
      await screen.findByRole("button", { name: zh("agents.action.update") }),
    ).toBeTruthy();
    const docs = await screen.findByRole("button", {
      name: zh("agents.action.docs"),
    });
    fireEvent.click(docs);
    expect(mock.openExternal).toHaveBeenCalledWith(
      "https://example.test/missing",
    );
  });

  it("preview 默认关；打开写 agents.catalog.enabled，不动本设备的开关偏好", async () => {
    mock.agents.mockResolvedValue([
      catalog("acp:prev", { stage: "preview" }),
      catalog("acp:other", { stage: "preview", catalogEnabled: true }),
    ]);
    view();
    const prev = await screen.findByRole("switch", {
      name: `PREV ${zh("agents.row.mode")}`,
    });
    const other = screen.getByRole("switch", {
      name: `OTHER ${zh("agents.row.mode")}`,
    });
    expect(prev.getAttribute("aria-checked")).toBe("false");
    expect(other.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(prev);
    await waitFor(() =>
      expect(mock.updateSettings).toHaveBeenCalledWith({
        agents: { catalog: { enabled: ["acp:other", "acp:prev"] } },
      }),
    );
  });

  it("preview 已打开时关掉：从 enabled 里去掉这一家", async () => {
    mock.agents.mockResolvedValue([
      catalog("acp:other", { stage: "preview", catalogEnabled: true }),
    ]);
    view();
    fireEvent.click(
      await screen.findByRole("switch", {
        name: `OTHER ${zh("agents.row.mode")}`,
      }),
    );
    await waitFor(() =>
      expect(mock.updateSettings).toHaveBeenCalledWith({
        agents: { catalog: { enabled: [] } },
      }),
    );
  });
});

describe("目录 Agent 的详情", () => {
  const workspace = { id: "w1", name: "w", rootPath: "/w" } as Workspace;

  beforeEach(() => {
    useCanvasStore.setState({ workspace });
  });
  afterEach(() => useCanvasStore.setState({ workspace: null }));

  it("只有安装、登录、能力三节，没有 Hook 与技能、零注入启动、凭据", async () => {
    mock.agents.mockResolvedValue([
      catalog("acp:ready", {
        capabilities: ["contextLink", "browser", "resume"],
        acp: {
          support: "native",
          program: "ready",
          installed: true,
          resume: "load",
          capabilities: {
            load: true,
            resume: false,
            list: false,
            close: false,
            logout: false,
            image: false,
            audio: false,
            embeddedContext: false,
            mcpHttp: false,
            mcpSse: false,
            authMethods: [
              { id: "oauth", name: "OAuth", type: "agent", supported: true },
            ],
          },
        },
      } as Partial<AgentInfo>),
    ]);
    const { container } = view("cli:acp:ready");
    for (const group of [
      "agents.group.install",
      "agents.group.login",
      "agents.group.capabilities",
    ]) {
      expect(
        await screen.findByRole("heading", { name: zh(group) }),
      ).toBeTruthy();
    }
    expect(screen.getByRole("button", { name: "OAuth" })).toBeTruthy();
    expect(
      [...container.querySelectorAll("[data-bit]")].map((node) =>
        node.getAttribute("data-bit"),
      ),
    ).toEqual(["load", "mcp"]);
    for (const absent of [
      "agents.group.launch",
      "agents.group.injection",
      "agents.row.artifacts",
      "agents.row.bareLaunch",
    ]) {
      expect(screen.queryByText(zh(absent))).toBeNull();
    }
    // 目录行不为集成状态发请求（`mode: "none"`）。
    expect(mock.integration).not.toHaveBeenCalledWith("acp:ready");
  });

  it("没有登录方式、没有生效的能力位：这两节不出现", async () => {
    mock.agents.mockResolvedValue([catalog("acp:ready")]);
    view("cli:acp:ready");
    await screen.findByRole("heading", { name: zh("agents.group.install") });
    expect(
      screen.queryByRole("heading", { name: zh("agents.group.login") }),
    ).toBeNull();
    expect(
      screen.queryByRole("heading", { name: zh("agents.group.capabilities") }),
    ).toBeNull();
  });
});

describe("目录行的状态判定", () => {
  const row = catalog("acp:old");
  it("低于条目下限才算过旧；没有版本不算", () => {
    expect(
      catalogOutdated({ ...row, probe: { ...row.probe!, version: "0.1.0" } }),
    ).toBe(true);
    expect(catalogOutdated(row)).toBe(false);
    expect(
      catalogOutdated({ ...row, probe: { ...row.probe!, version: null } }),
    ).toBe(false);
  });

  it("禁用 > preview > 没装 > 过旧 > 要登录", () => {
    const old = { ...row, probe: { ...row.probe!, version: "0.1.0" } };
    const facts = { loginRequired: true };
    expect(agentState(old, null, "disabled", facts)).toBe("disabled");
    expect(
      agentState({ ...old, stage: "preview" }, null, "default", facts),
    ).toBe("preview");
    expect(
      agentState(
        { ...old, stage: "preview", catalogEnabled: true, installed: false },
        null,
        "default",
        facts,
      ),
    ).toBe("installNeeded");
    expect(agentState(old, null, "default", facts)).toBe("updateNeeded");
    expect(agentState(row, null, "default", facts)).toBe("loginNeeded");
    expect(agentState(row, null, "default")).toBe("ready");
  });

  it("登录那一位读设置文档里的 probes[id].auth", () => {
    const settings = {
      agents: {
        probes: {
          "acp:a": { auth: { required: true } },
          "acp:b": { auth: { required: false } },
        },
      },
    };
    expect(loginRequiredOf(settings, "acp:a")).toBe(true);
    expect(loginRequiredOf(settings, "acp:b")).toBe(false);
    expect(loginRequiredOf(settings, "acp:c")).toBe(false);
    expect(loginRequiredOf(undefined, "acp:a")).toBe(false);
  });
});
