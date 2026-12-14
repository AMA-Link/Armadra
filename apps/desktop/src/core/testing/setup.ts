import { afterAll, beforeEach } from "vitest";
import { setSessionModeForTest } from "@armadra/shared";
import { removeTempDirs } from "./temp-dir";

// 每个测试文件跑完删掉它经 `tempDir()` 建的临时目录（见 temp-dir.ts）。
// setupFiles 里注册的 afterAll 最先注册、最后执行，排在文件自己的收尾之后：
// 服务器、数据库先关，目录后删。
afterAll(removeTempDirs);

// 测试起的 core 用的是开发者真实的 HOME：启动时的一次性迁移与 Codex 的信任
// 记录都会写进真实的 ~/.codex、~/.claude。用例要测它们就显式传临时目录与 env。
process.env.ARMADRA_NO_GLOBAL_WRITES = "1";

// 密钥同理：测试起的 core 不碰开发者真正的钥匙串（以及它里面旧名字的条目迁移）。
// 要测别的后端的用例显式传 env 与假工具。
process.env.ARMADRA_SECRET_BACKEND ??= "file";

// 选前预检（`agent/preflight.ts`）：测试机上没有真装的 CLI，缺省不核对装没装。
// 要测它的用例经 `setPreflightDepsForTest` 显式注入。
process.env.ARMADRA_PREFLIGHT_PROBES ??= "skip";

// 会话模式（Armadra#1208）总开关默认关，产品只留终端；这里的既有用例覆盖的是
// ACP 路径，所以每个用例先打开它。验证「关着」的用例自己 `setSessionModeForTest(false)`。
// beforeAll 里起 core 的文件先于 beforeEach，所以这里也先开一次。
setSessionModeForTest(true);
beforeEach(() => setSessionModeForTest(true));
