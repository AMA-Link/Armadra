import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

import { ContextMenu, ContextMenuTrigger } from "./context-menu";

afterEach(cleanup);

describe("ContextMenuTrigger", () => {
  // 触发区常常包着整块正文（画布舞台、列表）：它自己加 `select-none`，里面
  // 所有没有显式撤销的文字都会选不中、复制不了。
  it("不替内容加 select-none，调用方要不可选就自己写", () => {
    render(
      <ContextMenu>
        <ContextMenuTrigger data-testid="plain">正文</ContextMenuTrigger>
        <ContextMenuTrigger data-testid="row" className="select-none">
          行
        </ContextMenuTrigger>
      </ContextMenu>,
    );

    expect(screen.getByTestId("plain").classList.contains("select-none")).toBe(
      false,
    );
    expect(screen.getByTestId("row").classList.contains("select-none")).toBe(
      true,
    );
  });
});
