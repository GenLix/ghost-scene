# Ghost Scene

[English](README.md)

> **由作者定义世界，让 AI 活在其中。**

一个**纯单机** AI 原生交互 RPG 叙事与演出引擎：融合确定性世界规则、角色私有记忆隔离、功能型与 AI 驱动型 NPC 分层、四层记忆反思压缩以及节拍可控的混合 AI 导演。

[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
![Status](https://img.shields.io/badge/status-v3_alpha-8b5cf6)

![Ghost Scene 界面预览](docs/assets/ghost-scene-ui.png)

## 项目定位与设计原则

- **纯单机架构（不做多人游戏）**：专注单机交互叙事体验，不引入多人联机同步或多租户并发复杂度。
- **可内嵌 / 独立后台服务**：既可作为本地独立后台服务启动，也可作为叙事子系统内嵌到其他游戏引擎或客户端平台。
- **语言无关的协议内核**：当前参考实现基于 Bun + TypeScript + SQLite，但核心资产是**声明式 JSON 故事包规范**与**严谨的 HTTP + JSON 回合协议**；在跑通完整叙事流程后，可按目标平台需求平滑移植或以任意语言重写。

## V3 核心能力

- **零 AI 确定性探索**：移动、观察、拾取/放下、操作场景固定机关、检索游戏内档案均由规则内核确定性执行（**0 次 LLM 调用**），同场可见 AI NPC 自动记录静默目击（`witnessed`）记忆。
- **功能型（`scripted`）与 AI 驱动型（`ai`）NPC 分层**：商店掌柜、补给点等功能型 NPC 完全由关键词/条件脚本驱动（支持 `transfer_item` 确定性交易道具），实现**零 LLM 调用 + 零记忆库行开销**。
- **公开印象与私密人设隔离**：角色拆分 `publicDescription`（玩家 `inspect` 可见的表面印象）与 `profile` / `secrets`（严格仅注入该角色自身上下文，永不外泄）。
- **四层记忆 + L0 置顶保护 + 反思压缩**：
  - **L0 置顶核心锚点**：重要初始记忆与规范事实（`pinned = 1`）独立保护，历经 200+ 回合与多轮归档压缩绝不被挤出。
  - **L1 短期工作记忆** + **L2 中英文 FTS5 情景召回** + **L3 实体认知账本（信任/怀疑度）与阶段反思摘要（`reflection`）**，长回合上下文体积恒定可控。
- **反幻觉与空间真实防线**：
  - **远程传音空间防错觉**：`groundTruth` 显式声明 `interactionChannel: "remote"` 与 `playerInSameLocation: false`（且不泄露玩家位置与手持物），杜绝隔空传音时出现“看着你站在面前”的错觉。
  - **道具区分场景内与玩家手上**：支持固定场景物件（`placement: "scene"`，不可拾取、可直接在场景内使用）与便携道具（`placement: "portable"`，需拾取至背包手上使用）。
  - **对话回合 NPC 锚定**：玩家与某 NPC 直接对话或远程联络时，该角色行动空间锁定为 `wait`，防止聊到一半自行离开。
  - **容错重试**：对瞬时 HTTP 错误、Schema 修复与 `MODEL_TIMEOUT` 支持有限重试。
- **混合节拍导演与生态演化**：
  - **被动探索零打断**：纯探索回合触发导演节拍时，动态 Schema 将 `awakenCharacterIds` 锁死为 `maxItems: 0`，杜绝 NPC 无故插话。
  - **结构化进度感知**：导演实时掌握剩余主线节拍、结局解锁要求、停滞计数与当前时段。
  - **确定性日程表与受控传闻**：基于 `timeCycle` 与 `schedule` 实现零 LLM 角色昼夜轮转，并在同场 AI NPC 间受控传播非机密公开见闻（严格隔离 `secret` 标签）。
- **通用道具能力系统**：摆脱顶层手机绑定，任意道具均可声明 `communicator`（传音铜铃、无线电、手机等）或 `archive`（地方志、古籍、离线浏览器等）能力。

## 快速开始

需要 [Bun](https://bun.sh/) 与兼容 OpenAI Chat Completions 协议的模型端点（仅真实大模型游玩需要配置 `.env`；本地离线测试与观测脚本无需 API Key）。

```bash
bun install
bunx playwright install chromium
cp .env.example .env
# 在 .env 中填写 LLM_BASE_URL、LLM_API_KEY、LLM_MODEL（建议配置 LLM_MAX_RETRIES=1）

# 启动 12 区域文字冒险示例《灰烬边陲》
bun run play:adventure

# 或启动默认验证故事（监听 http://localhost:8787）
bun run dev
```

## 长程压力观测与防过拟合盲测脚本（200+ / 300+ 回合）

运行无硬性断言中断的全流程观测脚本，集中验证多日长回合下的记忆留存、反思压缩、反幻觉、功能型 NPC 零开销、远程空间防错觉、日常闲聊与结局收敛：

```bash
# 示例剧本：《灰烬边陲》（stories/ashen-frontier，210 回合）
bun run observe:adventure:offline   # 离线本地脚本模型（0 费用，约 0.3 秒）
bun run observe:adventure           # 使用 .env 中配置的真实大模型运行

# 独立防过拟合盲测剧本：《霜岭电报站》（stories/frost-relay，315 回合，含深度闲聊与摸索）
bun run observe:holdout:offline
bun run observe:holdout
```

观测报告自动输出至 `data/observations/latest.md`（人类可读摘要 + 探针明细 + 全回合总表）与 `data/observations/latest.jsonl`（原始结构化日志）。

## 架构概览

```mermaid
flowchart LR
  Client[宿主游戏 / Web 原型] --> Engine[单机权威叙事引擎]
  Engine --> Rules[确定性世界规则与日程]
  Engine --> Store[SQLite + FTS5 存储层]
  Engine --> Harness[Runtime Harness]
  Harness --> Director[混合节拍 AI 导演]
  Harness --> AI_NPC[记忆隔离 AI NPC]
  Engine --> Scripted_NPC[零开销功能型 NPC]
  Engine --> Pack[声明式 JSON 故事包]
```

生产 Runtime Harness 仅位于 `src/runtime-harness/`；开发门禁与观测脚本位于 `scripts/`，两者保持严格隔离边界。

## 故事包结构

```text
stories/ashen-frontier/
├── manifest.json          # 主角、昼夜时段 timeCycle、导演节拍、初始物品归属
├── world/                 # 地图索引与按需加载地点块
├── characters/            # AI 与功能型 NPC（公开印象、私密人设、底牌、日程表）
├── items.json             # 场景固定物件与便携道具 + communicator/archive 能力
├── archives/              # 按需加载的静态资料页
├── story/                 # 主线节拍、事件与结局
└── assets/                # 白名单视觉资源
```

校验故事包合法性：

```bash
bun run story:check:adventure
bun run story:check:holdout
STORY_ROOT=stories/my-story bun run story:check:release
```

## 质量验证

`./scripts/check.sh` 为唯一完整项目门禁，涵盖架构与层级边界检查、故事包禁代码检查、文档与链接完整性检查、TypeScript 类型检查、全部 3 套故事包校验、前后端构建、Bun 单元/集成测试、Playwright 端到端测试与空白字符检查。

最近一次完整门禁结果：**363 个 Bun 测试 + 32 个 Playwright 测试 = 395 项自动化测试**（含 210 回合与 315 回合离线长程压力观测）。默认测试套件使用确定性假模型，不产生任何付费调用。

## 许可证

本项目依据 [Apache License 2.0](LICENSE) 授权。
