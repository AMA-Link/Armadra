import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { localRuntimeApi } from "@/api/client";
import type { HostCheckout, HostReadiness } from "@/api/settings";
import { useT } from "@/app/preferences-store";
import { lk } from "@/panels/settings/local-key";
import {
  ResponsiveDialog,
  ResponsiveDialogContent,
  ResponsiveDialogFooter,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
} from "@/panels/ResponsiveDialog";
import { PlatformIcon } from "@/panels/settings/pages/execution-hosts/PlatformIcon";
import { Button } from "@/ui/button";
import { Input } from "@/ui/input";
import { Spinner } from "@/ui/spinner";
import { StatusPill } from "@/ui/status-pill";
import { type CheckoutRequest, useCheckoutDialogStore } from "./checkout-store";

/** 对话框用到的四个调用；展示页换成假的。 */
export interface CheckoutApi {
  hostCheckout: (
    hostId: string,
    workspaceId: string,
  ) => Promise<HostCheckout | null>;
  registerHostCheckout: (
    hostId: string,
    workspaceId: string,
    rootPath: string,
  ) => Promise<HostCheckout>;
  removeHostCheckout: (hostId: string, workspaceId: string) => Promise<boolean>;
  hostReadiness: (
    hostId: string,
    workspaceId: string,
  ) => Promise<HostReadiness>;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 目标机原生路径的占位：Windows 用盘符，其余用 POSIX。 */
function placeholder(platform: string | undefined): string {
  return platform === "win32" ? "C:\\src\\project" : "/home/user/project";
}

/**
 * 检出目录对话框：项目在这台机器上的位置。没登记是一个路径输入（目标机的原生
 * 绝对路径，原样显示不转换）；登记了显示路径与就绪状态（就绪、需要拉取，或被
 * 拒绝的原因），可以移除。从新建菜单来时，就绪后确认才继续新建。
 */
export function CheckoutDialog({
  api = localRuntimeApi,
}: {
  api?: CheckoutApi;
}) {
  const request = useCheckoutDialogStore((state) => state.request);
  const close = useCheckoutDialogStore((state) => state.close);
  if (request === null) return null;
  return (
    <CheckoutBody
      key={request.machine.hostId}
      request={request}
      api={api}
      onClose={close}
    />
  );
}

function CheckoutBody({
  request,
  api,
  onClose,
}: {
  request: CheckoutRequest;
  api: CheckoutApi;
  onClose: () => void;
}) {
  const t = useT();
  const client = useQueryClient();
  const { machine, workspaceId } = request;
  const [path, setPath] = React.useState("");
  const [problem, setProblem] = React.useState<string | null>(null);
  const settled = React.useRef(false);

  const key = lk("host-checkout", machine.hostId, workspaceId);
  const checkout = useQuery({
    queryKey: key,
    queryFn: () => api.hostCheckout(machine.hostId, workspaceId),
    retry: false,
  });
  const registered = checkout.data ?? null;
  const readiness = useQuery({
    queryKey: [...key, "readiness", registered?.rootPath],
    queryFn: () => api.hostReadiness(machine.hostId, workspaceId),
    enabled: registered !== null,
    retry: false,
    staleTime: 0,
  });

  const register = useMutation({
    mutationFn: () =>
      api.registerHostCheckout(machine.hostId, workspaceId, path.trim()),
    onSuccess: () => {
      setProblem(null);
      void client.invalidateQueries({ queryKey: key });
    },
    onError: (error) => setProblem(message(error)),
  });
  const remove = useMutation({
    mutationFn: () => api.removeHostCheckout(machine.hostId, workspaceId),
    onSuccess: () => {
      setProblem(null);
      setPath("");
      void client.invalidateQueries({ queryKey: key });
    },
    onError: (error) => setProblem(message(error)),
  });

  const finish = (
    result: Parameters<NonNullable<CheckoutRequest["resolve"]>>[0],
  ) => {
    if (settled.current) return;
    settled.current = true;
    request.resolve?.(result);
    onClose();
  };
  const ready = registered !== null && readiness.data !== undefined;
  const proceeding = request.resolve !== undefined;
  const canConfirm = !proceeding || ready;

  return (
    <ResponsiveDialog
      open
      onOpenChange={(open) => {
        if (!open) finish(null);
      }}
    >
      <ResponsiveDialogContent className="z-[var(--z-dialog)]">
        <ResponsiveDialogHeader>
          <ResponsiveDialogTitle>
            {t("machines.checkout.title", { name: machine.name })}
          </ResponsiveDialogTitle>
        </ResponsiveDialogHeader>
        {checkout.isPending ? (
          <Spinner />
        ) : registered === null ? (
          <form
            className="flex flex-col gap-1"
            onSubmit={(event) => {
              event.preventDefault();
              if (path.trim() !== "") register.mutate();
            }}
          >
            <label
              className="text-meta text-muted-foreground"
              htmlFor="machine-checkout-path"
            >
              {t("machines.checkout.path")}
            </label>
            <Input
              id="machine-checkout-path"
              // eslint-disable-next-line jsx-a11y/no-autofocus -- 设计要求：对话框打开时焦点落到首个输入
              autoFocus
              value={path}
              placeholder={placeholder(machine.platform)}
              onChange={(event) => setPath(event.target.value)}
            />
            {problem !== null && (
              <span role="alert" className="text-meta text-danger-text">
                {problem}
              </span>
            )}
          </form>
        ) : (
          <div className="flex flex-col gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <PlatformIcon platform={machine.platform} />
              <span
                className="min-w-0 flex-1 truncate font-mono text-body"
                title={registered.rootPath}
              >
                {registered.rootPath}
              </span>
              {readiness.isPending ? (
                <StatusPill
                  size="sm"
                  tone="queued"
                  label={t("machines.checkout.checking")}
                />
              ) : readiness.data !== undefined ? (
                <StatusPill
                  size="sm"
                  tone={readiness.data.fetchNeeded ? "attention" : "done"}
                  label={t(
                    readiness.data.fetchNeeded
                      ? "machines.checkout.fetch"
                      : "machines.checkout.ready",
                  )}
                />
              ) : null}
            </div>
            {(readiness.error ?? null) !== null && (
              <span role="alert" className="text-meta text-danger-text">
                {message(readiness.error)}
              </span>
            )}
            {problem !== null && (
              <span role="alert" className="text-meta text-danger-text">
                {problem}
              </span>
            )}
          </div>
        )}
        <ResponsiveDialogFooter>
          {registered !== null && (
            <Button
              type="button"
              variant="ghost"
              disabled={remove.isPending}
              onClick={() => remove.mutate()}
            >
              {t("machines.checkout.remove")}
            </Button>
          )}
          <Button type="button" variant="ghost" onClick={() => finish(null)}>
            {t("dialog.cancel")}
          </Button>
          {registered === null ? (
            <Button
              type="button"
              disabled={path.trim() === "" || register.isPending}
              onClick={() => register.mutate()}
            >
              {t("machines.checkout.register")}
            </Button>
          ) : (
            <Button
              type="button"
              disabled={!canConfirm}
              onClick={() =>
                finish(
                  readiness.data === undefined
                    ? null
                    : { checkout: registered, ref: readiness.data.ref },
                )
              }
            >
              {t("dialog.confirm")}
            </Button>
          )}
        </ResponsiveDialogFooter>
      </ResponsiveDialogContent>
    </ResponsiveDialog>
  );
}

export default CheckoutDialog;
