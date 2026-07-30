# Interactive Horror Game Framework

一个由 AI 驱动、由作者约束的单机交互式恐怖游戏框架。玩家只能提交服务器投影出的世界内动作；关键节点、合法状态变化和固定结局来自版本化故事包，模型不能改写世界规则。

## 启动

```bash
bun install
bunx playwright install chromium
cp .env.example .env
./scripts/check.sh
bun run dev
```

开发服务器默认监听 `http://localhost:8787`，健康检查为 `GET /api/health`。

## 配置

- `PORT`：HTTP 端口，默认 `8787`。
- `DATABASE_PATH`：单机存档的 SQLite 路径。
- `STORY_ROOT`：可替换的故事包目录；默认是完整测试故事 `stories/fixture`。
- `LLM_BASE_URL`：兼容 Chat Completions 的模型服务根地址。
- `LLM_API_KEY`：模型服务密钥。
- `LLM_MODEL`：模型名称。
- `LLM_TIMEOUT_MS`：单次模型请求超时，默认 `60000` 毫秒。

默认单元测试与浏览器测试只使用脚本化假模型，不会调用付费服务。`bun run dev` 会读取上述 `LLM_*` 变量；真实模型评估是显式配置后才进行的可选操作。

## 三层边界

1. 游戏引擎位于 `src/`，负责规则校验、存档事务、NPC 私有记忆、按需检索和 AI 导演。Runtime Harness 是引擎内部的运行与检索能力，不是测试工具或剧本创作助手。
2. 游戏故事包位于 `stories/<story>/`，是可发行、可替换的作者内容单元，包含索引、地点、角色、物品、节点、事件、可选手机内容与素材。更换 `STORY_ROOT` 即可装载另一个符合相同 schema 的故事。
3. 前端位于 `web/`，只展示服务器返回的可见信息和合法操作。地图推测与笔记保存在浏览器本地；笔记不进入剧情状态，重新开始后仍保留。

开发 Harness 由 `scripts/check-harness.sh` 和测试组成，只验证架构边界；它与引擎内的 Runtime Harness 相互隔离。故事内容按索引和当前回合按需读取，不会在启动时一次性加载全部角色、记忆或素材。

当前运行队列面向单进程服务；README 不承诺多进程横向并发安全。
