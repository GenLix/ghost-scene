# Ghost Scene V3 实施计划

关联设计文档：`docs/superpowers/specs/2026-12-04-singleplayer-rpg-engine-v3-design.md`

## 阶段 1：Schema、契约、存储与容错底座
1. **红绿测试**：编写 `tests/runtime-harness/v3-foundation.test.ts` 覆盖：
   - `MODEL_TIMEOUT` 在 `maxRetries >= 1` 时有限重试并在耗尽后抛 `MODEL_TIMEOUT`；
   - 核心记忆 L0 `pinned: true` / `importance >= 90` 在 30+ 条记忆压缩后仍保留在检索结果中，归档产生 `kind: "reflection"` 反思摘要；
   - `entity_ledger` 持久化 `trust` / `suspicion` 并兼容旧库自动迁移。
2. **实现改动**：
   - `src/contracts.ts`：`MemoryKind` 增加 `"reflection"`，`EntityLedgerEntry` 增加可选 `trust`/`suspicion`，`StateMutation` 增加 `transfer_item`，`GameView` 增加 `timeOfDay`、场景道具 `placement` 与 `use` 动作、角色 `mode`。
   - `src/story/schema.ts` & `src/story/validate.ts`：
     - `ItemSchema` 增加 `placement: "portable" | "scene"`；
     - `EffectSchema` 增加 `transfer_item`；
     - `ConditionSchema` 增加 `relationship`（检查某 NPC 对玩家信任/怀疑阈值）；
     - `CharacterIndexEntrySchema` 与 `CharacterSchema` 增加 `mode: "ai" | "scripted"`、`publicDescription`、`secrets`、`schedule`、`scripted` 规则配置、`InitialMemorySchema.pinned`；
     - `ManifestSchema` 增加可选 `timeCycle`。
   - `src/store/database.ts` & `src/store/sqlite-store.ts` & `src/store/runs.ts` & `src/core/perception.ts`：
     - `entity_ledger` 自动迁移 `trust` / `suspicion` 列；
     - `previewCharacterInitialization` 跳过 `scripted` 角色，对 `pinned === true || importance >= 90` 设置 `pinned: true`；
     - `canonicalEventWitnesses` 跳过 `scripted` 角色；
     - `retrieveMemories` L0 置顶配额提升至 6，纳入 `reflection` 摘要；
     - `compactCharacterMemories` 保护 `pinned = 1` / `canon` / `reflection`，归档生成结构化 `reflection` 摘要，并在反思超过 4 条时二级折叠。
   - `src/ai/json-caller.ts`：支持 `MODEL_TIMEOUT` 有限重试。

## 阶段 2：运行时规则、功能型 NPC、导演与反幻觉增强
1. **红绿测试**：编写 `tests/runtime-harness/v3-engine.test.ts` 覆盖：
   - 功能型 NPC（`mode: "scripted"`）确定性响应对话与商店交易（`transfer_item`），零 LLM 调用、零 `memories` 行；
   - `inspect` 角色只返回 `publicDescription`，绝不泄露 `profile` / `secrets`；
   - 场景内固定道具（`placement: "scene"`）不可 `take`，可直接在场景内 `use`；便携道具在地面未拾取时 `use` 报 `ITEM_NOT_IN_INVENTORY`；
   - 对话回合目标 NPC `allowedActions` 锚定为 `[{ type: "wait" }]`；
   - 远程传音 `NpcGroundTruth` 显式注入 `interactionChannel: "remote"`、`playerInSameLocation: false` 且不泄露玩家所在位置；
   - 导演被动探索回合锁定 `awakenCharacterIds` 为 `maxItems: 0`，且接收结构化 `progress` 进度感知；
   - 确定性时段日程（`timeCycle` + `schedule`）零 LLM 轮转 NPC 位置；
   - 受控传闻扩散仅传播非机密高重要度公开见闻。
2. **实现改动**：
   - `src/core/rules.ts`：支持场景内道具 `use`、`transfer_item` effect、`relationship` condition。
   - `src/runtime-harness/npc.ts`：扩展 `NpcGroundTruth`（空间频道、场景/手持道具区分、时段、关系状态），升级 `NPC_SYSTEM` 远程空间防错觉与软幻觉治理规则，支持可选 `relationshipDelta`。
   - `src/runtime-harness/director.ts`：新增 `allowAwaken` 动态约束与 `worldState.progress` 进度感知字段。
   - `src/runtime-harness/run-turn.ts`：集成功能型 NPC 零记忆/零模型处理、对话锚定、`inspect` 公开印象隔离、确定性日程推进、受控传闻扩散、被动探索导演零打断与关系值落库。
   - `src/api/view.ts`：向客户端投影 `placement`、场景道具 `use`/`useTargets`、`timeOfDay`、角色 `mode`。

## 阶段 3：深化《灰烬边陲》剧本与 200+ 回合压力观测
1. 深化 `stories/ashen-frontier/`：
   - 全部 4 位 AI NPC 拆分 `publicDescription`、`profile`、`secrets`、多层次背景与置顶核心记忆，并配置时段日程表；
   - 新增功能型商店老板 NPC `merchant_chen`（陈掌柜，位于集市，售卖/交付火折与补给线索，零模型调用、零记忆）；
   - 新增固定场景交互物（如 `ruin_stele` 残碑、`altar_brazier` 星坛火盆，`placement: "scene"`）与便携道具形成明确区分；
   - 配置 `timeCycle`（晨/午/暮/夜，每 8 回合切一时段）。
2. 升级 `scripts/observe-playthrough.ts`：
   - 默认构建 **200+ 回合**结构化压力测试脚本（分幕推进：零 AI 大地图巡游 + 时段日程流转 + 商店交易 + 固定场景道具交互 + 多次对话锚定 + 远程传音防错觉 + 软幻觉试探 + 24~200 回合多次记忆压缩后的核心记忆召回验证 + 传闻扩散 + 终局通关），并控制真实 LLM 触发次数在合理范围。
   - 更新 `tests/story/ashen-frontier.test.ts` 与 `tests/story/observe-playthrough.test.ts`。

## 阶段 4：前端适配与双语 README 更新
1. 更新 `web/src/App.tsx`、`web/src/InventoryPanel.tsx`、`web/src/api.ts`、`web/src/styles.css`：
   - 场景物品区清晰区分“场景机关/物件（可直接操作）”与“地面可拾取物品”；背包区明确“随身手持道具”；展示角色“功能型/脚本”标识与当前时段。
2. 更新 `README.md` 与 `README_zh-CN.md`：
   - 明确纯单机、可内嵌/独立后台服务、语言无关协议定位，更新 V3 架构能力、目录结构、观测脚本说明与实测用例数。

## 阶段 5：全量验收
1. 运行离线 200+ 回合观测脚本 `bun run observe:adventure:offline` 验证全流程 0 异常收敛结局。
2. 执行 `./scripts/check.sh` 与 `bun run story:check:adventure` 全量门禁。
