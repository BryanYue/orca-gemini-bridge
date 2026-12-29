---
name: gemini-bridge
description: 通过 gemini-bridge MCP 按三档分诊规则将合适的个人任务后台派发给闲置的 Gemini 网页版（对话/云端任务）或 Gemini.app（任务模式），支持模型与思考等级映射、进度追踪与待审批提醒。
---

# 使用 `gemini-bridge` 分流任务到 Gemini（三档分诊 + 模型映射）

不要把所有任务无脑派给 Gemini。每次派活前，先按以下三档分诊，把主力额度留给高杠杆判断，把 Gemini 闲置额度用在边界清晰的独立子任务上。

## 一、三档分诊决策矩阵

| 去向 | 适用特征 | 典型任务 | 边界与验收 |
| :--- | :--- | :--- | :--- |
| **留在主力 Agent**<br>（AGY / Codex / Claude） | 强上下文连续性、高思考强度、宿主机密钥/联网/发布权限，或改动极小 | • 跨多文件重构、核心架构设计<br>• 高 effort 复杂归因与排障<br>• `git push` / `gh` / `ssh` / `npm install` / 发版<br>• 主力自己 ≤15 秒就能顺手改完的小改动 | 派发本身有往返开销，小改不要外包；高权限与发布动作不离主控 |
| **优先派给 Gemini 网页版**<br>（`target="web"` / `mode="readonly_text"` 或 `mode="web_task"`） | 无需直接改本地文件，贴关键片段即可完成，或需要云端多步网页调研 | • `readonly_text`：技术选型对比、报错栈初筛、算法/SQL/正则推导、大纲起草<br>• `web_task`（网页「任务」模式）：云端多步资料调研、长文档初稿合成，以及未显式指定 `mode` 的 `code`/`review` 任务（默认自动走 `web_task` 以避免纯对话拒答；显式传 `mode="readonly_text"` 仍走普通对话） | 零本地文件风险、无需关联目录、不弹审批卡；优先于 App Task 模式；追问会自动新开干净会话并携带前序结论（`work_type` 切换为 `code`/`review` 时自动升至 `web_task`） |
| **派给 Gemini.app 任务模式**<br>（`target="app"` + `dir`） | 必须直接读多个仓内文件或落盘修改并跑本地测试，且范围边界明确、可量化验收 | • 给已有模块补单元测试并跑通<br>• 按明确规格写独立工具函数 / 修小 Bug<br>• 仓内只读巡检梳理并输出清单到 `result.md`<br>• 补类型标注与模块文档 | 前置：目标目录已在 `Gemini.app` 关联；完成后**主力必须看 `git diff` 并本地复验** |

## 二、通用语义模型与思考等级映射（`work_type`）

派发时优先传 `work_type` 自动选择模型与思考等级（也可传 `model` / `effort` 覆盖；`model` 支持 `auto|fast|thinking|pro`，并兼容 `flash|helium|carbon|neon` 旧别名；`xhigh`/`max` 映射为网页最高档 `high`）：

| `work_type` | 适用任务 | 自动映射模型 | 思考等级 |
| :--- | :--- | :--- | :--- |
| `extract` | 提取、搜索、盘点、核对、固定单测 | `fast` | `medium` |
| `implement` | 机制明确的单模块实现与综合 | `fast` | `high` |
| `code` | 代码生成与复杂实现 | `pro` | `xhigh`（网页映射 `高`） |
| `review` | 深度分析、架构审查、复杂归因 | `pro` | `xhigh`（网页映射 `高`） |

## 三、并发与调用约定

- 当前默认并发上限：**App 5 槽 + 网页版 5 槽 = 10 槽**（可在 Orca Settings 调整 `1–10`）。并发派发时不要超过当前可用槽位上限。
- 派发：`dispatch(brief, dir?, target?, mode?, work_type?, model?, effort?, permission_cap?, allow_web_fallback?, wait_seconds?, background?)`
  - **禁止尝试提权**：`permission_cap` 只能等于或低于用户设置档位（`ask` / `safe_auto` / `full_access`）。
  - 默认短等 `120s`：返回 `status: "running"` 时**切勿重派**，稍后调 `status(task_id=...)` 回收。
  - 返回 `status: "needs_approval"` 时提醒用户在 Orca 侧边栏点击「切去 Gemini 审批」。
- 追问：`followup(task_id, text, work_type?, model?, effort?)`（网页版自动带前序结论新开会话并保留短标题，避免多轮卡转）。
- 取消：`cancel(task_id)` 释放槽位。
- **Lead Bot / 编排协调者**：需要并行收发编排邮件的协调者会话，调用 `dispatch` / `followup` 时优先传 `background: true`（或较短 `wait_seconds`），避免同步等待 `120s` 阻塞其他 worker 协作，稍后用 `status(task_id=...)` 回收。
- **目录边界**：禁止把 `~/.orca/bots/*` 目录作为 `target="app"` 的 `dir`（应传具体代码仓/worktree 目录或走网页版）。
