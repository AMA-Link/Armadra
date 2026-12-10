import * as React from "react";
import type { WorkflowDraft, WorkflowStep } from "@armadra/shared";
import { WORKFLOW_LIMITS } from "@armadra/shared";

import { useT } from "@/app/preferences-store";
import { Button } from "@/ui/button";
import {
  Field,
  FieldError,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from "@/ui/field";
import { Input } from "@/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/ui/select";
import { Switch } from "@/ui/switch";
import { Textarea } from "@/ui/textarea";
import {
  type ExpectMode,
  expectEmpty,
  expectMode,
  filesError,
  intoValid,
  leadIntegrateStep,
} from "./model";

export interface StepDeliveryFieldsProps {
  draft: WorkflowDraft;
  step: WorkflowStep;
  patch: (value: Partial<WorkflowStep>) => void;
  /** 联动改别的步骤（各 `integrate.into` 必须相同）。 */
  setDraft: (next: WorkflowDraft) => void;
  /** 工作区能汇合：本机、有写入与执行权限（契约 §142.3）；Git 与否由 core 起跑时判。 */
  integrateSupported: boolean;
  /** 工作区是否配了检查命令；`null` 表示读不到（成员），不显示「去设置」。 */
  checkConfigured: boolean | null;
  onOpenSettings: () => void;
}

/** 步骤表单里的交付要求（`prompt`）与汇合（`collect`）；其他种类不渲染。 */
export function StepDeliveryFields(props: StepDeliveryFieldsProps) {
  const { step } = props;
  if (step.kind === "prompt")
    return <ExpectFields key={step.id} {...props} step={step} />;
  if (step.kind === "collect")
    return <IntegrateFields key={step.id} {...props} step={step} />;
  return null;
}

function ExpectFields({
  step,
  patch,
}: StepDeliveryFieldsProps & {
  step: Extract<WorkflowStep, { kind: "prompt" }>;
}) {
  const t = useT();
  const mode = expectMode(step);
  const expect = step.expect ?? null;
  const [text, setText] = React.useState((expect?.files ?? []).join("\n"));
  const lines = text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const fileError = filesError(lines);
  const setMode = (next: ExpectMode) => {
    if (next === "inherit") patch({ expect: undefined });
    else if (next === "off") patch({ expect: null });
    else patch({ expect: expect ?? {} });
  };
  const setExpect = (value: NonNullable<typeof expect>) =>
    patch({ expect: { ...expect, ...value } });
  return (
    <FieldSet data-slot="workflow-editor-expect">
      <FieldLegend variant="label">{t("workflow.expect.title")}</FieldLegend>
      <Select value={mode} onValueChange={(v) => setMode(v as ExpectMode)}>
        <SelectTrigger
          size="sm"
          className="w-full"
          aria-label={t("workflow.expect.title")}
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {(["inherit", "off", "custom"] as const).map((item) => (
            <SelectItem key={item} value={item}>
              {t(`workflow.expect.mode.${item}`)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {mode === "custom" ? (
        <>
          <Field orientation="horizontal">
            <FieldLabel htmlFor="workflow-editor-expect-commit">
              {t("workflow.expect.commit")}
            </FieldLabel>
            <Switch
              id="workflow-editor-expect-commit"
              size="sm"
              checked={expect?.commit === true}
              onCheckedChange={(commit) => setExpect({ commit })}
            />
          </Field>
          <Field orientation="horizontal">
            <FieldLabel htmlFor="workflow-editor-expect-note">
              {t("workflow.expect.note")}
            </FieldLabel>
            <Switch
              id="workflow-editor-expect-note"
              size="sm"
              checked={expect?.note === true}
              onCheckedChange={(note) => setExpect({ note })}
            />
          </Field>
          <Field>
            <FieldLabel htmlFor="workflow-editor-expect-files">
              {t("workflow.expect.files")}
            </FieldLabel>
            <Textarea
              id="workflow-editor-expect-files"
              rows={3}
              className="font-mono"
              value={text}
              aria-invalid={fileError ? true : undefined}
              onChange={(event) => {
                const value = event.target.value;
                setText(value);
                setExpect({
                  files: value
                    .split("\n")
                    .map((line) => line.trim())
                    .filter((line) => line !== ""),
                });
              }}
            />
            {fileError ? (
              <FieldError>
                {t(`workflow.expect.error.${fileError}`, {
                  max:
                    fileError === "tooMany"
                      ? WORKFLOW_LIMITS.expectFiles
                      : WORKFLOW_LIMITS.expectFile,
                })}
              </FieldError>
            ) : null}
          </Field>
          {expectEmpty(step) ? (
            <FieldError>{t("workflow.expect.error.empty")}</FieldError>
          ) : null}
        </>
      ) : null}
    </FieldSet>
  );
}

function IntegrateFields({
  draft,
  step,
  patch,
  setDraft,
  integrateSupported,
  checkConfigured,
  onOpenSettings,
}: StepDeliveryFieldsProps & {
  step: Extract<WorkflowStep, { kind: "collect" }>;
}) {
  const t = useT();
  const integrate = step.integrate ?? null;
  const lead = leadIntegrateStep(draft);
  const leadStep = draft.steps.find((item) => item.id === lead);
  const leadInto =
    leadStep?.kind === "collect" ? (leadStep.integrate?.into ?? null) : null;
  // 第二个汇合起 `into` 只读：以第一个为准（§142.4）。
  const follower = lead !== null && lead !== step.id && integrate !== null;
  const into = follower ? (leadInto ?? "") : (integrate?.into ?? "");
  const intoBad = !follower && into !== "" && !intoValid(into);
  const setInto = (value: string) => {
    const next = value === "" ? null : value;
    setDraft({
      ...draft,
      steps: draft.steps.map((item) =>
        item.kind === "collect" && item.integrate
          ? { ...item, integrate: { ...item.integrate, into: next } }
          : item,
      ),
    });
  };
  return (
    <FieldSet data-slot="workflow-editor-integrate">
      <Field orientation="horizontal">
        <FieldLabel htmlFor="workflow-editor-integrate">
          {t("workflow.integrate.title")}
        </FieldLabel>
        <Switch
          id="workflow-editor-integrate"
          size="sm"
          checked={integrate !== null}
          disabled={!integrateSupported && integrate === null}
          onCheckedChange={(on) =>
            patch({
              integrate: on
                ? leadInto !== null
                  ? { into: leadInto }
                  : {}
                : undefined,
            })
          }
        />
        {!integrateSupported ? (
          <span className="text-meta text-muted-foreground">
            {t("workflow.integrate.unsupported")}
          </span>
        ) : null}
      </Field>
      {integrate !== null ? (
        <>
          <Field>
            <FieldLabel htmlFor="workflow-editor-integrate-into">
              {t("workflow.integrate.into")}
            </FieldLabel>
            <Input
              id="workflow-editor-integrate-into"
              size="sm"
              className="font-mono"
              maxLength={WORKFLOW_LIMITS.integrateInto}
              value={into}
              readOnly={follower}
              aria-invalid={intoBad ? true : undefined}
              placeholder={t("workflow.integrate.intoDefault")}
              onChange={(event) => setInto(event.target.value)}
            />
            {intoBad ? (
              <FieldError>{t("workflow.integrate.intoInvalid")}</FieldError>
            ) : null}
          </Field>
          <Field orientation="horizontal">
            <FieldLabel htmlFor="workflow-editor-integrate-check">
              {t("workflow.integrate.check")}
            </FieldLabel>
            <Switch
              id="workflow-editor-integrate-check"
              size="sm"
              checked={integrate.check === true}
              onCheckedChange={(check) =>
                patch({ integrate: { ...integrate, check } })
              }
            />
            {checkConfigured === false ? (
              <Button variant="link" size="sm" onClick={onOpenSettings}>
                {t("workflow.integrate.toSettings")}
              </Button>
            ) : null}
          </Field>
        </>
      ) : null}
    </FieldSet>
  );
}
