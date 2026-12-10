/**
 * 绑定浏览器驱动通道；绑不上就放弃、不拦窗口（浏览器节点答 `browser_unavailable`）。
 *
 * 下载目录是 Electron 现问的（`app.getPath("downloads")`），在没有该目录的环境
 * （临时 HOME 的 CI 运行器、受限账户）会同步抛错。它必须和绑定一起落在这里的
 * try 里：作为实参在调用处求值时，同步异常绕过 `.catch`，整个 `start()` 被拒，
 * core 永远不起、窗口永远不开。
 */
export async function bindDriveChannel<T>(
  install: (downloadsDirectory: string) => Promise<T>,
  downloadsDirectory: () => string,
  report: (message: string) => void,
): Promise<T | undefined> {
  try {
    return await install(downloadsDirectory());
  } catch (error) {
    report(
      `Browser drive channel unavailable: ${error instanceof Error ? error.message : error}\n`,
    );
    return undefined;
  }
}
