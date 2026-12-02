# Ghost Scene V2 通用 RPG 叙事与演出引擎架构设计

日期：2026-12-01  
状态：已确认设计，准备实施

## 1. 升级目标

将 Ghost Scene 从“恐怖悬疑专用框架”升级为**面向通用 RPG 的三层 AI 叙事与演出引擎**，在保留当前主依赖（Bun + TypeScript + SQLite + Zod + React/Vite）和严格三层边界的前提下：

1. **确定性探索与地图系统（零 AI 介入）**：地图探索、移动、观察、物品拾取/放下/检查、静态资料查阅全部由世界规则内核即时完成，不调用 AI，并自动向同场可见 NPC 写入私有目击记忆（静默目击）。
2. **手机彻底道具化（通用 Item Capabilities）**：手机不再是框架级特权或必选能力，而是作为道具的一种能力组合（`communicator` 远程联络、`archive` 静态资料查阅、`mapReveal` 底图解锁），可适配任意题材（智能手机、传音玉简、无线电、古籍卷宗等）。
3. **独立世界记录 + 可配置导演回合节奏（Director Cadence）**：玩家所有操作均写入独立 `world_log`。导演按故事包配置的节奏（如位置切换、每 N 次行动、互动后、等待时）以及强制中断条件（关键节拍、目标受阻、停滞偏离）按需唤醒，通过增量游标读取最新世界记录，把控剧情进度、防止走偏。
4. **混合导演模式 + NPC 演员私密戏份指令（Stage Direction）**：导演既可触发作者预置事件，也可合法调度 NPC 位置，并向指定 NPC 下发带 TTL 生命周期的私密戏份指令（临时目标 + 表演指导）。NPC 作为经验老道的演员，在严格记忆隔离与 Ground Truth 约束下完成表演。
5. **长回合反遗忘与反幻觉体系**：四层分桶记忆架构（L0 永久核心锚点、L1 短期工作记忆、L2 标签 + SQLite FTS5 情景召回、L3 实体认知账本 + 阶段压缩摘要）与五道反幻觉防线（证据等级分离、Ground Truth 优先、封闭世界无知权、状态与台词解耦、指令 TTL）。
6. **存储解耦（`GameStore` 抽象层）**：将分散在业务层的裸 SQL 收拢到 `src/store/` 接口下，默认提供 `SqliteGameStore`，为后续无缝切换 PostgreSQL（多人 Web 服务）或嵌入 RPG 客户端本地存档做好准备。

## 2. 技术与目录边界

延续 `ARCHITECTURE.md` 与 `AGENTS.md` 契约：

- 生产 Runtime Harness 仅存于 `src/runtime-harness/`。
- 开发 Harness 仅存于 `scripts/`。
- `src/` 与 `web/` 禁止引入 `scripts/`、`tests/`、`checkpoints/` 等开发产物。
- 存储层 SQL 仅允许存在于 `src/store/` 内（通过 `GameStore` 抽象接口对外提供能力）。
- 故事包仅含声明式 JSON 与静态素材，不含可执行代码。

## 3. 存储抽象与数据结构（`src/store/`）

### 3.1 `GameStore` 抽象接口
新增 `src/store/store.ts` 定义统一存储契约，`src/store/sqlite-store.ts` 提供 `SqliteGameStore` 实现，保留 `openDatabase()` 与既有函数兼容适配，逐步消除 `src/server.ts`、`src/api/view.ts`、`src/runtime-harness/` 中的直接 SQL 查询。

### 3.2 新增与增强表结构（SQLite）
1. **`memories` 增强与索引**：
   - 新增列：`pinned INTEGER NOT NULL DEFAULT 0`、`archived INTEGER NOT NULL DEFAULT 0`。
   - 证据类型 `MemoryKind` 扩展为：`"canon" | "experienced" | "witnessed" | "hearsay" | "inference"`。
   - 复合索引：`idx_memories_owner_rank(run_id, character_id, archived, importance DESC, turn DESC, id ASC)`、`idx_memories_owner_turn(run_id, character_id, archived, turn DESC, id ASC)`、`idx_memory_tags_tag(tag, memory_id)`。
2. **`memories_fts`（SQLite FTS5 全文检索表）**：
   - 使用确定性中英文混合分词（英文词元 + CJK 单字/双字切片），严格附带 `run_id` 与 `character_id` 过滤，零跨角色泄漏。
3. **`world_log`（独立世界记录表）**：
   - 字段：`seq`（自增）、`run_id`、`turn`、`action_type`、`location_id`、`summary`、`details_json`。
   - 仅记录公开世界事实与玩家行为，不写入 NPC 私有思维或秘密。
4. **`character_directions`（导演私密戏份指令表）**：
   - 字段：`run_id`、`character_id`、`objective`、`guidance`、`issued_turn`、`expires_at_turn`（主键 `(run_id, character_id)`，新指令覆盖旧指令，过期自动失效）。
5. **`entity_ledger`（NPC 私有实体认知账本）**：
   - 字段：`run_id`、`character_id`、`entity_id`、`stance`、`known_facts_json`、`updated_turn`（按对象覆盖更新，体积恒定不随回合数线性增长）。
6. **`run_engine_state` 扩展**：
   - 新增：`last_director_log_seq`、`actions_since_director`、`director_notes`。

## 4. 四层分桶记忆与五道反幻觉防线

### 4.1 四层分桶检索（`retrieveTieredMemories`）
单角色上下文按独立配额组装（默认上限 20，严禁重要事件挤掉近期对话）：
- **L0 永久锚点（Pinned Canon）**：`pinned = 1` 或 `kind = 'canon'`，独立配额（上限 4），永不被流水账挤出。
- **L1 短期工作记忆（Working Memory）**：最近 `turn DESC` 的非 `inference`、非归档记忆，独立配额（上限 6）。
- **L2 情景召回（Episodic Retrieval）**：结合当前行动文本的 FTS5 匹配、实体标签、当前地点与重要度综合检索（排除 L0/L1），独立配额（上限 6）。
- **L3 认知账本、推论与阶段摘要**：
  - 独立注入 `entityLedger`；
  - `inference`（NPC 自主信念）单独限额（上限 2），绝不以 `experienced` 写入；
  - 超过阈值（24 条未归档普通记忆）时自动将最旧批次压缩为阶段摘要并标记旧记录 `archived = 1`（仍可被 FTS5 查回）。

### 4.2 五道反幻觉防线
1. **证据等级硬分离**：NPC `belief` 严格以 `kind: "inference"` 存储并标明未经证实。
2. **Ground Truth 优先**：NPC 上下文独立提供 `groundTruth`（当前回合、所在地点、在场可见角色、可见物品、允许动作），明确指示冲突时以当前客观状态为准。
3. **封闭世界实体约束与无知权**：NPC 仅基于自身档案、已知实体、私有记忆与当前感知作答；未知事项必须按人设表示不知情，严禁编造设定。
4. **状态与台词解耦**：世界状态仅由规则内核修改，台词不能改变世界事实。
5. **指令 TTL 与规则校验**：导演的位置调度与戏份指令必须通过白名单与被束缚状态校验，并按 `expires_at_turn` 自动过期。

## 5. 确定性探索、静默目击与导演节拍

### 5.1 探索动作零 AI
- `move`、`inspect`、`take`、`drop`、`item.search` 默认不调用 NPC LLM。
- 探索过程中在场可见 NPC 自动获得私有 `witnessed` 记忆（静默目击），不消耗模型调用。
- `inspect` 补全对当前地点与在场角色的公开描述反馈。
- `capabilities.inventory: false` 在规则层与视图层完全生效。

### 5.2 NPC 唤醒规则
NPC 仅在以下场景唤醒调用模型：
1. 玩家直接与该 NPC 互动（`talk`、`item.communicate`）；
2. 导演调度单显式唤醒该角色（`awakenCharacterIds`）或事件要求角色即时回应；
3. 特定本地对话的同场可见角色按需回应。

### 5.3 导演唤醒节奏（`directorCadence`）与中断
故事包 `manifest.json` 可选配置 `directorCadence`：
- `onLocationChange?: boolean`（默认 `false`）
- `everyNActions?: number`（可选正整数）
- `onInteraction?: boolean`（默认 `false`）
- `onWait?: boolean`（默认 `false`）

无论节拍配置如何，以下**紧急中断条件**必定触发导演判断：
- `blocked_goal`（关键目标受阻需恢复或切替代路线）
- `stalled`（满足作者定义的停滞触发器）
- `phase_entry`（进入新剧情阶段）

导演被唤醒时接收：公开 `worldState`、`recentWorldLog`（`seq > last_director_log_seq`）、`directorNotes`、`eligibleEvents`。导演可返回：
- `eventIds`（合法预置事件）
- `awakenCharacterIds`
- `relocations`（合法未束缚 NPC 位置调度）
- `characterDirections`（私密戏份指令，带 `ttlTurns`）
- `directorNotes`（宏观备忘，绝不泄漏给 NPC）

## 6. 通用道具能力系统（替代顶层手机）

- 道具定义 `ItemSchema` 支持可选 `capabilities`：
  - `communicator`：`label`、`history`、`contacts`（含自定义 `callLabel` / `messageLabel`）
  - `archive`：`label`、`pages`（关键词检索 + 条件解锁 + 懒加载正文文件）
- 玩家动作扩展为通用道具交互：
  - `{ type: "item.communicate", itemId, characterId, mode: "call" | "message", text? }`
  - `{ type: "item.search", itemId, query }`
- 规则内核强制校验玩家当前持有该道具且道具具备对应能力。
- 新增通用视图端点 `GET /api/game/item?runId=...&itemId=...` 返回 `ItemDeviceView`。
- `manifest.capabilities.phone` 设为可选遗留兼容字段（`stories/fixture` 迁移为玩家初始持有的 `"phone"` 道具，验证全流程无顶层手机依赖）。

## 7. 前端 HTML 原型升级

- **历史叙事日志**：`GameView` 提供 `recentHistory`（最近若干回合的叙事记录），前端支持查看当前回合与过往叙事流。
- **跨页签反馈**：在顶部公共反馈条展示最新行动结果，在背包/道具面板操作后无需切回场景即可看到反馈。
- **道具化工具面板**：基于玩家所持道具的 `capabilities` 动态展示联络/查阅界面（例如“手机”或“传音玉简”）；故事包无此类道具时不显示。
- **可视化节点地图**：`MapPanel` 展示确认地图的轻量 SVG 节点连线并高亮当前所在地点，保留本地推测地图。
- **交互与健壮性**：中文可读错误提示、重新开始二次确认、空输入拦截、AI 调用层支持 Markdown JSON Fence 提取与有限容错重试。
