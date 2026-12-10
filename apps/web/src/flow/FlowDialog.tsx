import type * as React from "react";

import { useT } from "@/app/preferences-store";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/ui/dialog";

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
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="w-[min(100vw-96px,1280px)] max-w-none sm:max-w-none">
        <DialogTitle className="sr-only">{t("flow.chart")}</DialogTitle>
        <DialogDescription className="sr-only">
          {t("flow.inspector")}
        </DialogDescription>
        {children}
      </DialogContent>
    </Dialog>
  );
}
