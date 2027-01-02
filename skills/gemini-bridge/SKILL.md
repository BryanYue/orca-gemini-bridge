---
name: gemini-bridge
description: 通过 gemini-bridge MCP 按三档分诊规则将合适的个人任务后台派发给闲置的 Gemini 网页版（对话/云端任务）或 Gemini.app（任务模式），支持网页版模型与思考等级映射、进度查询与待审批提醒。
---

# 使用 `gemini-bridge` 分流任务到 Gemini（三档分诊 + 模型映射）

不要把所有任务无脑派给 Gemini。每次派活前，先按以下三档分诊，把主力额度留给高杠杆判断，把 Gemini 闲置额度用在边界清晰的独立子任务上。

## 一、三档分诊决策矩阵

| 去向 | 适用特征 | 典型任务 | 边界与验收 |
| :--- | :--- | :--- | :--- |
| **留在主力 Agent**<br>（AGY / Codex / Claude） | 强上下文连续性、高思考强度、宿主机密钥/联网/发布权限，或改动极小 | • 跨多文件重构、核心架构设计<br>• 高 effort 复杂归因与排障<br>• `git push` / `gh` / `ssh` / `npm install` / 发版<br>• 主力自己 ≤15 秒就能顺手改完的小改动 | 派发本身有往返开销，小改不要外包；高权限与发布动作不离主控 |
| **优先派给 Gemini 网页版**<br>（`target="web"` / `mode="readonly_text"` 或 `mode="web_task"`） | 无需直接改本地文件，贴关键片段即可完成，或需要云端多步网页调研 | • `readonly_text`：技术选型对比、报错栈初筛、算法/SQL/正则推导、大纲起草<br>• `web_task`（网页「任务」模式）：云端多步资料调研、长文档初稿合成，以及未显式指定 `mode` 的 `code`/`review` 任务（默认自动走 `web_task` 以避免纯对话拒答；显式传 `mode="readonly_text"` 仍走普通对话） | 不读写本地文件、无需关联目录、不走审批卡；优先于 App Task 模式；追问会新开会话，只带任务标题和最近一次回答的前 4000 字符（`work_type` 切换为 `code`/`review` 时自动升至 `web_task`） |
| **派给 Gemini.app 任务模式**<br>（`target="app"` + `dir`） | 必须直接读多个仓内文件或落盘修改，且范围边界明确、可量化验收 | • 给已有模块补单元测试<br>• 按明确规格写独立工具函数 / 修小 Bug<br>• 仓内巡检梳理，清单写到 `result.md`<br>• 补类型标注与模块文档 | 前置：目标目录已在 `Gemini.app` 关联。桥接器限制不了 App 写文件（巡检类任务也一样）；完成后**主力必须看 `git status` / `git diff` 并本地复验、自己跑测试** |

## 二、通用语义模型与思考等级映射（`work_type`）

**只对网页版生效。** Gemini.app 任务只记录 `work_type` / `model` / `effort`，不切换 App 的模型和思考等级。

网页版派发时优先传 `work_type` 自动选择模型与思考等级（也可传 `model` / `effort` 覆盖；`model` 支持 `auto|fast|thinking|pro`，并兼容 `flash|helium|carbon|neon` 旧别名；`effort` 只接受 `low|medium|high|xhigh`，其中 `xhigh` 在网页上选「高」）。切换是尽力而为，实际值看 `applied_mode_label`。

| `work_type` | 适用任务 | 自动映射模型 | 思考等级 |
| :--- | :--- | :--- | :--- |
| `extract` | 提取、搜索、盘点、核对、固定单测 | `fast` | `medium` |
| `implement` | 机制明确的单模块实现与综合 | `fast` | `high` |
| `code` | 代码生成与复杂实现 | `pro` | `xhigh`（网页映射 `高`） |
| `review` | 深度分析、架构审查、复杂归因 | `pro` | `xhigh`（网页映射 `高`） |

## 三、并发与调用约定

- 当前默认并发上限：**App 5 槽 + 网页版 5 槽 = 10 槽**（可在 Orca Settings 调整 `1–10`）。并发派发时不要超过当前可用槽位上限。
- 派发：`dispatch(brief, dir?, target?, mode?, work_type?, model?, effort?, permission_cap?, allow_web_fallback?, timeout_min?, wait_seconds?, background?)`
  - **禁止尝试提权**：`permission_cap` 只能等于或低于用户设置档位（`ask` / `safe_auto` / `full_access`）。
  - `allow_web_fallback=true`：只对自动路由（不传 `target` 或 `auto`）到 App 的带 `dir` 任务生效，App 槽位全忙时改走网页版（只带任务书文本，不接触本地文件）。`target="app"` 不溢出。App 与网页版之间没有其他自动切换。
  - 投递完成后默认再短等 `45s`（上限 `160s`），整次调用还要加上等空槽和投递的时间。返回 `status: "running"` 时**切勿重派**，用 `status(task_id, wait_seconds)` 等结果。
  - 返回 `status: "needs_approval"` 时提醒用户在 Orca 侧边栏点击「切去 Gemini 审批」。
  - 返回 `reason: "maybe_sent"` 表示发送时中断或没能确认，Gemini 可能已经收到。**不要直接重派**，先请用户按 `attention.next_steps` 说的地方看一眼（网页版还没写完的对话，在别的标签页里可能看不到）；槽位留在 `error`，确认后再释放。
  - 返回 `status: "cancelled"`、`reason: "stopped_in_browser"` 表示这一轮在浏览器里被人手动停掉了，槽位已经空出来，没有要处理的事。`result` 是停下前写的部分，不完整，**不要当结论用**；一个字没写时是空的。把 `message` 转告用户，不要自己重派。
  - 任务需要用户处理时，返回里有 `attention`。`attention.retry_safe` 为 `false` 时**不要自己重发**，把 `next_steps` 转告用户。为 `true` 只表示再发一次不会在 Gemini 里多出一条，不代表再发一次就会成功：先按 `next_steps` 解决原因。
  - `dispatch` / `followup` 直接报错时没有 `retry_safe`。参数错误（`-32602`）一定没发出，改好再发；其他报错看文字里列出的下一步，没有明说这次没发给 Gemini，就按 `false` 处理。
  - Orca 插件启用且通知开着时，待审批、完成、失败会通知用户（取消和在浏览器里停掉的不通知）。通知发给用户，不会回到本会话，结果仍用 `status` 取。
- 追问：`followup(task_id, text, work_type?, model?, effort?, permission_cap?, timeout_min?, wait_seconds?, background?)`（网页版新开会话，只带任务标题和最近一次回答的前 4000 字符，避免多轮卡转；原任务书里的要求需要时请在追问里重述）。
- 等结果：`status(task_id, wait_seconds)` 会等到任务结束、需要审批或到时间再返回，**不要反复调 `status` 查询**。`wait_seconds` 最大 `160`，到时间仍是 `running` 就再调一次。返回带 `[new_round]` 表示等的过程中任务已开始新一轮追问。命令行对应 `orca-gemini-bridge wait --task-id <id>`。
- 取消：`cancel(task_id)`，网页版最长约 20 秒才返回。还没发出去就取消的不会再发，返回的 `message` 会说明，槽位直接空出来；这时如果带 `error`，是输入框里的文字没清掉，转告用户。已经发出去的，确认停下后才释放槽位；关掉标签页停不下 Gemini；确认不了时槽位置为 `error`，把 `attention.next_steps` 转告用户：先到里面说的地方看它停了没有，再用里面的命令（或在面板里）释放。超时后槽位留在 `error` 的也一样，先释放再追问。
- 工作区改动：已结束的 App 任务，在单任务返回和任务列表里都带 `workspace_changed`。`true` 任务期间这个目录所在的 Git 工作区有改动，`false` 没有，`null` 不知道（不是 Git 仓库、git 失败或超时、没确认 Gemini 已停下等），不要当成没改动。转述时说「任务期间有改动」，不要说成「Gemini 改的」：用户或别的 Agent 同时在改也算。看不到被 Git 忽略的文件。它只是事后比较，挡不住任何写入；要和别的改动隔开，给任务单独一个 worktree。
- **Lead Bot / 编排协调者**：需要并行收发编排邮件的协调者会话，调用 `dispatch` / `followup` 时优先传 `background: true`（或较短 `wait_seconds`），稍后用 `status(task_id=...)` 回收（需要停下来等时加 `wait_seconds`）。`background: true` 只省掉投递后的等待：`dispatch` 仍要等空槽（默认最长 `60s`）并完成投递才返回；`followup` 不排队，槽位忙时直接报 `busy`。
- **目录边界**：禁止把 `~/.orca/bots/*` 目录作为 `target="app"` 的 `dir`（应传具体代码仓/worktree 目录或走网页版）。
