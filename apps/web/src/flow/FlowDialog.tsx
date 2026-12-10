import type * as React from "react";

import { useT } from "@/app/preferences-store";
import {
  ResponsiveDialog,
  ResponsiveDialogContent,
  ResponsiveDialogDescription,
  ResponsiveDialogTitle,
} from "@/panels/ResponsiveDialog";

/** 放大后的流程图：宽 `min(100vw − 96px, 1280px)`，图在左、检视面板在右。 */
export function FlowDialog({
  open,
  onOpenChange,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: React.ReactNode;
}) {
  const t = useT();
  return (
    <ResponsiveDialog open={open} onOpenChange={onOpenChange}>
      <ResponsiveDialogContent className="w-[min(100vw-96px,1280px)] max-w-none sm:max-w-none">
        <ResponsiveDialogTitle className="sr-only">
          {t("flow.chart")}
        </ResponsiveDialogTitle>
        <ResponsiveDialogDescription className="sr-only">
          {t("flow.inspector")}
        </ResponsiveDialogDescription>
        {children}
      </ResponsiveDialogContent>
    </ResponsiveDialog>
  );
}
