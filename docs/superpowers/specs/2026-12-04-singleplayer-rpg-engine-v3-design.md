# Ghost Scene V3 单机通用 RPG 叙事引擎架构设计

日期：2026-12-04  
状态：已确认设计，实施中

## 1. 产品定位与边界声明

Ghost Scene 是**纯单机 AI 叙事与演出引擎**（不做多人联机、不做多用户并发集群）：

- **定位**：围绕“确定性世界权威 + 私有记忆隔离 + 混合导演节拍 + 可通关叙事闭环”跑通完整单机交互叙事流程。
- **部署与集成形态**：既可作为独立本地/后台服务运行，也可作为可嵌入子系统接入其他游戏引擎或客户端平台。
- **语言与协议无关性**：当前参考实现为 Bun + TypeScript + SQLite，但引擎核心依赖的是**声明式故事包契约（JSON）与清晰的无状态请求/响应协议（HTTP + JSON）**；逻辑跑通后，可按目标平台需求平滑移植或以其他语言重写。

## 2. V3 升级目标（核心 11 项 + AI 小镇机制融合）

1. **NPC 角色分层：功能型（`scripted`）与 AI 驱动型（`ai`）**
   - 商店店员、告示牌守卫、渡口车夫等功能型 NPC 声明 `mode: "scripted"`，完全由确定性脚本规则响应对话与交易（如交付/售卖道具、设置标记），**零 LLM 调用**。
   - **功能型 NPC 零记忆开销**：不写入初始记忆、不记录目击/对话感知、不触发记忆检索与压缩，也不参与导演 `awakenCharacterIds`/`characterDirections`。
2. **公开印象与私密人设分离**
   - `CharacterSchema` 拆分 `publicDescription`（公开外貌、身份与第一印象）与 `profile` / `secrets`（私密性格动机与核心底牌）。
   - 玩家 `inspect` 角色时仅展示 `publicDescription`（无配置时兼容回退 `profile`），严禁泄漏私密人设与 `secrets`。
3. **核心记忆 L0 置顶保护 + 反思压缩（Reflection Consolidation）**
   - 初始核心记忆（`pinned: true` 或 `importance >= 90`）与关键 `canon` 事实以 `pinned = 1` 入库，归档压缩永不触碰 `pinned = 1` 条目，L0 检索独立配额扩充至最多 6 条，确保 200+ 回合后核心锚点不被 24 回合归档窗口挤出。
   - 升级记忆归档压缩（借鉴 Generative Agents Reflection）：归档旧碎记忆时，按重要度与实体去重提炼 `kind: "reflection"` 阶段反思摘要；当反思条目累计过多时再进行二级折叠，保证长回合上下文体积恒定。
4. **远程传音空间防错觉 + 软幻觉治理**
   - `NpcGroundTruth` 显式标注 `interactionChannel: "local" | "remote"`、`playerInSameLocation: boolean`、`sceneItemIds` 与（仅同场时可见的）`playerHeldItemIds`。
   - 远程传音时 NPC **只知道玩家不在现场**，绝不泄漏玩家当前位置；系统提示严禁描写面对面肢体动作或“看着你站在面前”。
   - 强化软幻觉治理：严禁编造未出现在档案、记忆、`groundTruth`、`entityLedger` 或 `knownEntities` 中的人名、地名、物品名、具体日期/数字或虚构往事细节。
5. **导演被动探索零打断 + 进度感知**
   - 当本回合为纯探索动作（`move` / `inspect` / `take` / `drop` / `item.search` / `phone.search`）且无强制剧情事件时，导演动态 Schema 将 `awakenCharacterIds` 锁定为 `maxItems: 0`，彻底杜绝探索过程中 NPC 被无故唤醒插话。
   - 导演 `worldState` 注入结构化 `progress`（总节拍数、已完成节拍、待推进节拍清单、结局解锁需求、`stagnationCount`、当前时段与角色关系概况），让导演具备精准的宏观进度感知。
6. **对话回合 NPC 锚定**
   - 当玩家本回合直接与某 NPC 对话或联络（`talk` / `phone.call` / `phone.message` / `item.communicate`），规则层将该目标 NPC 的 `allowedActions` 锁定为 `[{ type: "wait" }]`，防止聊到一半自己走出房间。
7. **`MODEL_TIMEOUT` 有限重试**
   - `createJsonCaller` 对 `fetch` 超时与流式读取超时纳入 `maxRetries` 有限重试范围（`maxRetries = 0` 时保持单次立即抛 `MODEL_TIMEOUT` 以兼容严格单次测试；运行时配置 `maxRetries >= 1` 容忍偶发网络/上游抖动）。
8. **道具区分场景内（`scene`）与玩家手上（`portable` / `inventory`）**
   - `ItemSchema` 新增 `placement: "portable" | "scene"`（默认 `"portable"`）。
   - `"scene"` 道具留在场景中（如火盆、石碑、机关闸门），不可 `take`，但支持**直接在场景内 `inspect` 与 `use`**（即便 `inventory: false` 亦可使用场景机关）。
   - `"portable"` 道具需拾取到玩家手上（`inventory`）方可使用；`GameView` 与 `NpcGroundTruth` 明确区分场景内物品与玩家持有物品。
9. **AI 小镇高价值机制（确定性日程表 + 结构化关系值 + 受控传闻扩散）**
   - **确定性日程表**：`ManifestSchema` 可选配置 `timeCycle`（时段列表与每时段回合数），角色可选配置 `schedule`（按时段轮转地点与活动），时段切换时由引擎零 LLM 确定性调度未锚定、未锁定的角色位置。
   - **结构化关系值**：`entity_ledger` 扩展 `trust`（-10~10）与 `suspicion`（0~10），支持 `NpcDecision.relationshipDelta` 有界更新及作为剧情条件（`relationship` condition）驱动支线。
   - **受控传闻扩散**：同地点多个 AI NPC 在节拍/时段切换时，允许将高重要度（`>= 70`）的非机密公开见闻以低可信度 `hearsay`（`credibility: 60`）确定性传播，严守 `secrets` 隔离红线。
10. **深化《灰烬边陲》剧本与 200+ 回合压力观测脚本**
    - 深化 `stories/ashen-frontier` 人物设定（公开印象 + 立体背景 + 私密底牌 + 置顶核心记忆 + 日程表），新增功能型杂货铺老板 NPC（确定性交易道具）、固定场景交互物（石碑/祭坛火盆）与多线探索内容。
    - 升级 `scripts/observe-playthrough.ts` 支持 **200+ 回合**长程压力测试，全面观测：L0 置顶记忆留存、归档与反思压缩、功能型 NPC 零记忆/零调用、对话锚定、远程防空间错觉、被动探索零打断、日程轮转、传闻隔离与最终结局收敛。
11. **更新中英文 README**
    - 同步更新 `README.md` 与 `README_zh-CN.md`，清晰声明单机/可嵌入/语言无关定位与 V3 核心架构能力。

## 3. 契约与架构边界

继续严格遵守 `AGENTS.md` 与 `ARCHITECTURE.md`：
- 生产 Runtime Harness 仅存于 `src/runtime-harness/`。
- 开发 Harness 与 200 回合观测脚本仅存于 `scripts/`。
- 全部新增 Schema 字段均带向后兼容默认值，不破坏 `stories/fixture` 及既有全部自动化测试。
- 每个子模块均采用红绿测试驱动，最终以 `./scripts/check.sh` 完整门禁收口。
