# Ghost Scene

[English](README.md)

> **由作者定义世界，让 AI 活在其中。**

一个面向自主 NPC、私有记忆与 AI 导演引导剧情的 AI 原生交互叙事引擎。

[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
![Status](https://img.shields.io/badge/status-early_alpha-8b5cf6)

![Ghost Scene 运行 Mist Village 验证故事的界面](docs/assets/ghost-scene-ui.png)

Ghost Scene 是一个服务器权威的 Bun/TypeScript 框架：作者定义并掌控世界的规范事实，AI 则在有边界的 NPC 和导演角色中活动。

## 为什么选择 Ghost Scene？

- **NPC 私有记忆：**每个 NPC 只会收到自己的角色资料、状态、感知与记忆。角色之间不会共享全知视角的对话历史。
- **有边界的 AI 导演：**导演只能从作者定义的可能性中选择，不能虚构合法事件或改写世界规则。
- **权威原子回合：**服务器会校验结构化动作与模型输出，再完整提交整个回合或将其回滚。
- **声明式故事包：**作者在可替换、按需加载的内容包中定义世界、角色、物品、剧情节点、事件、恢复路线与结局。

## 快速开始

需要 [Bun](https://bun.sh/) 和一个兼容 Chat Completions 的模型端点。

```bash
bun install
bunx playwright install chromium
cp .env.example .env
# Set LLM_BASE_URL, LLM_API_KEY, and LLM_MODEL.
bun run dev
```

开发服务器默认监听 `http://localhost:8787`。

## 工作原理

```mermaid
flowchart LR
  UI[Browser Client] --> Engine[Game Engine]
  Engine --> Rules[World Rules]
  Engine --> Harness[Runtime Harness]
  Harness --> Director[AI Director]
  Harness --> NPCs[Isolated NPC Contexts]
  Engine --> Pack[Declarative Story Pack]
```

浏览器只渲染服务器投影出的可见状态与合法动作。游戏引擎负责规则、持久化与原子回合；引擎内的 Runtime Harness 执行有边界的 AI 调用与私有检索。故事包始终是规范内容的权威来源。`scripts/` 下的开发 Harness 用于检查架构与发行边界，不属于生产 Runtime Harness。

## 故事包

每个可替换故事包都遵循相同的声明式结构：

```text
stories/my-story/
├── manifest.json
├── world/
├── characters/
├── items.json
├── story/
├── phone/        # optional
└── assets/
```

索引和当前回合共同决定需要加载哪些故事内容块。发布替换故事包前，请校验其 schema 与固定解法回放：

```bash
STORY_ROOT=stories/my-story bun run story:check:release
```

## 玩家体验

- 探索服务器投影出的地图，并且只能在已确认相邻的地点之间移动。
- 通过作者定义的合法动作检查、拿起、放下与使用可见物品。
- 在故事启用相应渠道时，与角色当面或通过手机交谈。
- 搜索可选的固定只读游戏内浏览器；它绝不会访问真实互联网。
- 在浏览器本地存储中保留地图推断与持久笔记。笔记不会进入权威故事状态，并且会在重新开始游戏后继续保留。

## 安全与记忆隔离

- **提示词注入：**玩家文本始终作为不透明数据传递，不能直接变成对引擎、NPC 或导演的指令。
- **私有记忆：**每次 NPC 调用只会收到该角色有边界的上下文；私有记忆在 SQLite 中按所有者隔离。
- **模型输出：**严格的结构化响应必须通过 schema 校验，并与作者定义的候选项核对，才能影响世界。无效输出会让整个回合失败，不会产生部分提交。
- **持久化：**权威存档状态与记忆保存在 SQLite 中。浏览器笔记被刻意限制在本地，绝不会进入服务器故事状态。
- **部署：**匿名安装 ID 不是身份认证。公开托管需要外部身份、限流与成本控制网关。

## 验证

`./scripts/check.sh` 是唯一的完整项目门禁。它会检查开发 Harness、TypeScript、故事校验、服务器与客户端构建、单元测试、浏览器测试以及空白字符。

最近一次完整门禁结果：**321 个 Bun 测试 + 32 个 Playwright 测试 = 353 个自动化测试**。默认测试套件使用脚本化假模型，不会发起付费调用。

## 当前范围

Ghost Scene 是一个**早期 Alpha 框架**，不是可用于生产环境的托管服务，也不是一款已经完成的商业恐怖游戏。附带的 **Mist Village** 故事是一个紧凑的端到端验证夹具。

- 真实 NPC 与导演响应需要兼容 Chat Completions 的模型端点，并可能产生服务商费用；默认测试使用脚本化假模型，不会发起付费调用。
- 服务器目前以单个 Bun 进程运行，并使用 SQLite。
- 匿名安装 ID 不是身份认证，因此公开托管需要外部身份与限流网关。
- 多人游戏、战斗、实时追逐、Godot、真实互联网浏览、云同步、多个存档槽位以及 AI 创作助手不在本次发行范围内。

## 参与贡献

欢迎提交 Issue 与范围明确的 Pull Request。请保持服务器权威边界、NPC 记忆隔离、作者定义的故事权威，以及生产 Runtime Harness 与开发 Harness 之间的区别。提交变更前请运行 `./scripts/check.sh`。

## 许可证

本项目依据 [Apache License 2.0](LICENSE) 授权。
