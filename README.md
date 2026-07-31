# Interactive Horror Game Framework

一个由 AI 驱动、由作者约束的单机交互式恐怖游戏框架。玩家只能提交服务器投影出的世界内动作；关键节点、合法状态变化和固定结局来自版本化故事包，模型不能改写世界规则。

## 启动

```bash
bun install
bunx playwright install chromium
./scripts/check.sh
cp .env.example .env
# 编辑 .env，填写非空的 LLM_BASE_URL、LLM_API_KEY、LLM_MODEL
bun run dev
```

开发服务器默认监听 `http://localhost:8787`，健康检查为 `GET /api/health`。
实际游戏服务会在模型 endpoint、key 或模型名称为空/无效时拒绝启动。

## 配置

- `PORT`：HTTP 端口，默认 `8787`。
- `DATABASE_PATH`：单机存档的 SQLite 路径。
- `STORY_ROOT`：可替换的故事包目录；默认是完整测试故事 `stories/fixture`。
- `LLM_BASE_URL`：兼容 Chat Completions 的模型服务根地址。
- `LLM_API_KEY`：模型服务密钥。
- `LLM_MODEL`：模型名称。
- `LLM_TIMEOUT_MS`：单次模型请求超时，默认 `60000` 毫秒。
- `MAX_CONCURRENT_TURNS`：单进程同时运行的模型回合上限，默认 `4`。
- `MAX_TURNS_PER_MINUTE`：单进程滚动一分钟内接纳的模型回合上限，默认 `60`。
- `MAX_NEW_RUNS_PER_MINUTE`：单进程滚动一分钟内新建或重开存档的上限，默认 `20`。

默认单元测试与浏览器测试只使用脚本化假模型，不会调用付费服务。配置真实模型后可显式运行 `bun run smoke:model`；它会发送一次真实请求，并验证严格的 `{ "ok": true }` 输出，不属于默认检查。

`x-installation-id` 只是单机安装标识，不是身份认证。上述额度在一个服务进程内对所有 installation 共享，用于限制匿名成本；多进程或公开部署仍必须在网关增加账号、IP 与总体流量策略。

## 发行校验与运行指标

默认门禁中的 `bun run story:check` 始终校验 `stories/fixture`，不会受环境中的 `STORY_ROOT` 影响。发布替换故事包前必须另外运行：

```bash
STORY_ROOT=stories/my-story bun run story:check:release
# 或
bun run story:check:release stories/my-story
```

声明了 `recoveryGoals` 的故事必须在 `story/index.json` 中提供 `solutionFile`，并为每个恢复事件及替代事件各写一条线性解法路线。发行校验会用路线中的固定随机种子、核心动作和预期事件，从全新内存存档经真实 `runTurn` 确定性回放到声明结局；缺少恢复目标的故事不得携带该文件。解法只属于发行期开发 Harness，生产启动、故事检索和游戏回合都不会读取它。

生产服务器仍按需加载故事，不会在启动时全量读取故事包。每个实际执行的回合会向标准输出写入一行 JSON 指标，保留受影响角色、按角色提交与检索的记忆 ID、读取的故事块、模型调用、被拒提案和总耗时；不记录玩家原文或模型输出。已提交请求的重复重试不会重复写指标，指标输出失败也不会改变游戏状态。

## 三层边界

1. 游戏引擎位于 `src/`，负责规则校验、存档事务、NPC 私有记忆、按需检索和 AI 导演。Runtime Harness 是引擎内部的运行与检索能力，不是测试工具或剧本创作助手。
2. 游戏故事包位于 `stories/<story>/`，是可发行、可替换的作者内容单元，包含索引、地点、角色、物品、节点、事件、可选手机内容与素材。更换 `STORY_ROOT` 即可装载另一个符合相同 schema 的故事。
3. 前端位于 `web/`，只展示服务器返回的可见信息和合法操作。地图推测与笔记保存在浏览器本地；笔记不进入剧情状态，重新开始后仍保留。

开发 Harness 由 `scripts/check-harness.sh` 和测试组成，只验证架构边界；它与引擎内的 Runtime Harness 相互隔离。故事内容按索引和当前回合按需读取，不会在启动时一次性加载全部角色、记忆或素材。

当前运行队列与匿名额度面向单进程服务；README 不承诺多进程横向并发安全。
