import { useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";

import { useT, usePreferencesStore } from "@/app/preferences-store";
import { ChecksView } from "@/panels/github/ForgeChecksSummary";
import { IssueDetail, PullDetail } from "@/panels/github/ForgeDetail";
import { ForgeHosted, forgeKeys } from "@/panels/github/ForgeHosted";
import { ForgeItemRow } from "@/panels/github/ForgeItemRow";
import { RemoteSwitcher } from "@/panels/github/RemoteSwitcher";
import {
  ForgeConfigs,
  forgeConfigKeys,
} from "@/panels/settings/pages/ForgeConfigs";
import { adapterInstallKey } from "@/acp/adapter-install";
import { AgentRow } from "@/panels/settings/pages/AgentsPage";
import { AgentDetailPage } from "@/panels/settings/pages/AgentDetailPage";
import { Card } from "@/ui/card";
import { Table, TableBody } from "@/ui/table";
import { LocalMachine } from "@/panels/settings/pages/execution-hosts/LocalMachine";
import { MachineDetail } from "@/panels/settings/pages/execution-hosts/MachineDetail";
import { MachinesTable } from "@/panels/settings/pages/execution-hosts/MachinesTable";
import { PairedMachines } from "@/panels/settings/pages/execution-hosts/PairedMachines";
import { PAIRED_FLEET } from "../fixtures/machines";
import { MachinesCanvasSamples } from "./machines-canvas";
import { integrationKey } from "@/panels/settings/pages/integration/use-integration";
import { CLI_GROUP, FLEET, idleJob } from "../fixtures/integration";
import {
  FORGE_CONFIGS,
  GITEA_ISSUE_COMMENTS,
  GITEA_ISSUE_DETAIL,
  GITLAB_CHECKS,
  GITLAB_COMMENTS,
  GITLAB_FILES,
  GITLAB_COMMITS,
  GITLAB_REVIEWERS,
  GITEA_FACETS,
  GITLAB_REPO,
  WORKSPACE_REPOSITORY,
  GITEA_DETECTION,
  GITEA_ISSUES,
  GITEA_PULLS,
  GITLAB_MR,
} from "../fixtures/forge";

const noop = () => undefined;

function Sample({
  caption,
  children,
}: {
  caption: string;
  children: ReactNode;
}) {
  return (
    <figure className="flex min-w-0 flex-col gap-2">
      <figcaption className="text-meta text-muted-foreground">
        {caption}
      </figcaption>
      {children}
    </figure>
  );
}

/**
 * `integration` 分区（设计展示页 §2.1，设计系统 §5.15）：设置页真的 Agent CLI
 * 主表、一家的子页与 SSH 主机表，喂假数据。
 *
 * 主表：正常 · 注入待更新 · 启动器异常 · 安装失败 · CLI 未检测到各一行；集成状态
 * 与安装任务预先放进 query 缓存（永不过期，不去请求 core）。子页：注入待更新、
 * 带两条本产品旧版本残留的那一家。SSH 主机：宽屏表格与窄屏条目。
 *
 * 托管平台（{@link ForgeSamples}）：Gitea 的 issue 列表、GitLab 的 MR 详情与设置页
 * 的配置行。
 */
function useCliCache() {
  const client = useQueryClient();
  // 渲染之前放好：行组件第一次读缓存就拿到，不出现「读取中」也不发请求。
  useState(() => {
    client.setQueryDefaults(["agent-integration"], { staleTime: Infinity });
    client.setQueryDefaults(["acp-adapter-install"], { staleTime: Infinity });
    for (const { agent, integration, jobs } of CLI_GROUP) {
      client.setQueryData(integrationKey(agent.id), integration);
      for (const target of ["cli", "adapter"] as const) {
        client.setQueryData(
          adapterInstallKey(agent.baseAgent ?? agent.id, target),
          jobs?.[target] ?? idleJob(agent.id, target),
        );
      }
    }
    return true;
  });
}

function CliTable() {
  useCliCache();
  return (
    <Card variant="table">
      <Table>
        <TableBody>
          {CLI_GROUP.map(({ agent }) => (
            <AgentRow key={agent.id} agent={agent} />
          ))}
        </TableBody>
      </Table>
    </Card>
  );
}

function CliDetail() {
  useCliCache();
  const stale = CLI_GROUP.find(({ integration }) => integration.stale);
  return stale ? (
    <div className="flex flex-col gap-6">
      <AgentDetailPage agent={stale.agent} />
    </div>
  ) : null;
}

/**
 * 托管平台：代码托管面板里 Gitea 的 issue 列表、GitLab 的 MR 详情（只读），与
 * 设置页的按主机 / 仓库配置。数据预先放进 query 缓存（永不过期），不请求 core。
 */
function ForgeSamples() {
  const t = useT();
  const locale = usePreferencesStore((state) => state.locale);
  const client = useQueryClient();
  useState(() => {
    client.setQueryDefaults(["forge"], { staleTime: Infinity, retry: false });
    const counts = {
      nextCursor: null,
      totalCount: 3,
      openCount: 3,
      closedCount: 412,
      page: 1,
      pageCount: 21,
      unsupported: [],
    };
    client.setQueryData(forgeKeys.issues(GITEA_DETECTION.repository, "open"), {
      items: GITEA_ISSUES,
      ...counts,
    });
    client.setQueryData(forgeKeys.pulls(GITEA_DETECTION.repository, "open"), {
      items: GITEA_PULLS,
      ...counts,
    });
    client.setQueryData(
      forgeKeys.facets(GITEA_DETECTION.repository),
      GITEA_FACETS,
    );
    client.setQueryData(forgeConfigKeys.all, FORGE_CONFIGS);
    const gitea = GITEA_DETECTION.repository;
    client.setQueryData(forgeKeys.issue(gitea, 21), GITEA_ISSUE_DETAIL);
    client.setQueryData(
      forgeKeys.issueComments(gitea, 21),
      GITEA_ISSUE_COMMENTS,
    );
    client.setQueryData(forgeKeys.pull(GITLAB_REPO, 12), GITLAB_MR);
    client.setQueryData(forgeKeys.pullChecks(GITLAB_REPO, 12), GITLAB_CHECKS);
    client.setQueryData(forgeKeys.pullFiles(GITLAB_REPO, 12), GITLAB_FILES);
    client.setQueryData(
      forgeKeys.pullReviewers(GITLAB_REPO, 12),
      GITLAB_REVIEWERS,
    );
    client.setQueryData(forgeKeys.pullCommits(GITLAB_REPO, 12), GITLAB_COMMITS);
    client.setQueryData(
      forgeKeys.pullComments(GITLAB_REPO, 12),
      GITLAB_COMMENTS,
    );
    return true;
  });
  return (
    <>
      <div className="flex min-w-0 flex-col gap-6">
        <Sample caption={t("forge.showcase.gitea")}>
          <div className="rounded-card border border-border">
            <ForgeHosted detection={GITEA_DETECTION} locale={locale} open />
          </div>
        </Sample>
      </div>
      <div className="flex min-w-0 flex-col gap-6">
        <Sample caption={t("forge.showcase.gitlab")}>
          <div className="min-w-0 rounded-card border border-border">
            <PullDetail
              repo={GITLAB_REPO}
              scope={null}
              number={12}
              locale={locale}
              onBack={() => {}}
            />
          </div>
        </Sample>
        <Sample caption={t("forge.showcase.issue")}>
          <div className="min-w-0 rounded-card border border-border">
            <IssueDetail
              repo={GITEA_DETECTION.repository}
              scope={null}
              number={21}
              locale={locale}
              onBack={() => {}}
            />
          </div>
        </Sample>
        <Sample caption={t("forge.showcase.remotes")}>
          <div className="min-w-0 rounded-card border border-border">
            <RemoteSwitcher
              repository={WORKSPACE_REPOSITORY}
              value="upstream"
              onChange={() => {}}
            />
          </div>
        </Sample>
        <Sample caption={t("forge.showcase.reference")}>
          <div className="flex min-w-0 flex-col gap-2">
            <ForgeItemRow kind="pull" item={GITLAB_MR} locale={locale} />
            <ChecksView checks={GITLAB_CHECKS} compact />
          </div>
        </Sample>
        <Sample caption={t("forge.showcase.board")}>
          <div className="min-w-0 rounded-card border border-border">
            <ForgeHosted
              detection={GITEA_DETECTION}
              locale={locale}
              open
              nav={{ tab: "pulls", query: "", view: "board", open: null }}
              onNav={() => {}}
            />
          </div>
        </Sample>
        <Sample caption={t("forge.showcase.settings")}>
          <ForgeConfigs />
        </Sample>
      </div>
    </>
  );
}

export default function IntegrationSection() {
  const t = useT();
  const machines = FLEET.flatMap((host) => (host.ssh ? [host.ssh] : []));
  const table = {
    hosts: machines,
    validating: null,
    onValidate: noop,
    onOpen: noop,
  };
  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <div className="flex min-w-0 flex-col gap-6 lg:col-span-2">
        <Sample caption={t("showcase.integration.cli")}>
          <CliTable />
        </Sample>
      </div>
      <div className="flex min-w-0 flex-col gap-6">
        <Sample caption={t("agents.showcase.detail")}>
          <CliDetail />
        </Sample>
      </div>
      <div className="flex min-w-0 flex-col gap-6">
        <Sample caption={t("executionHosts.showcase.table")}>
          <MachinesTable {...table} />
        </Sample>
        <Sample caption={t("executionHosts.showcase.compact")}>
          <div className="w-full max-w-[390px]">
            <MachinesTable {...table} compact />
          </div>
        </Sample>
      </div>
      <div className="flex min-w-0 flex-col gap-6">
        <Sample caption={t("machines.showcase.list")}>
          <div className="flex min-w-0 flex-col gap-(--space-section)">
            <LocalMachine name="" />
            <MachinesTable {...table} title={t("machines.group.ssh")} />
            <PairedMachines
              machines={PAIRED_FLEET}
              busy={null}
              onToggle={noop}
              onOpen={noop}
            />
          </div>
        </Sample>
      </div>
      <div className="flex min-w-0 flex-col gap-6">
        <Sample caption={t("machines.showcase.detail")}>
          <div className="flex min-w-0 flex-col gap-(--space-section)">
            <MachineDetail
              machine={PAIRED_FLEET[0]!}
              busy={false}
              resyncing={false}
              onToggle={noop}
              onResync={noop}
            />
          </div>
        </Sample>
      </div>
      <div className="flex min-w-0 flex-col gap-6 lg:col-span-2">
        <Sample caption={t("machines.showcase.canvas")}>
          <MachinesCanvasSamples />
        </Sample>
      </div>
      <ForgeSamples />
    </div>
  );
}
