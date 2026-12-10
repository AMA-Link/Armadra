/**
 * 时间线条目的版式（设计系统 §5.1）：只有两种形态。
 *
 *   * 无框行（过程）：工具、思考、活动组、计划行、已决议的审批。没有边框、底色、
 *     圆角；标题行是整行的折叠按钮，展开的内容缩进在左侧一条细线旁；
 *   * 抬起卡片（要人决定的、有产出的）：等答复的审批与提问、子代理。不画 1px 边框，
 *     层次只靠 `--shadow-card`。
 *
 * 栏宽与字号随时间线容器宽度分两档（`TimelineView` 的 `@container/timeline`）。
 */

/** 无框行：没有边框、底色、圆角。 */
export const ENTRY_ROW = "min-w-0";

/** 抬起卡片：`--card` 底、`--shadow-card`，不画边框。 */
export const ENTRY_CARD =
  "min-w-0 overflow-hidden rounded-card bg-card shadow-card";

/**
 * 行与卡片的标题按钮（`Button variant="ghost" size="sm"`）：整行宽、28 高。
 * 行悬停底色只在有悬停的设备上生效（`hover:` 已由按钮自身限定）。
 */
export const ENTRY_TRIGGER =
  "h-(--row-h) w-full min-w-0 justify-start gap-2 rounded-control px-1.5 font-normal disabled:opacity-100";

/** 行展开的内容：左侧一条细线，内容缩进。 */
export const ENTRY_BODY =
  "ms-3.5 flex min-w-0 flex-col gap-1.5 border-s border-border-soft ps-3.5 py-1";

/** 回合与输入框共用的栏：窄档满宽 12px 内边距，宽档 24px、上限 `--timeline-measure` 居中。 */
export const TIMELINE_COLUMN =
  "mx-auto w-full min-w-0 max-w-(--timeline-measure) px-3 @min-[640px]/timeline:px-6";
