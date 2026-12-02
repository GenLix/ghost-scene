import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";

import type { JsonModel, ModelRequest } from "../src/ai/call-json";
import { createHandler, writeTurnMetrics } from "../src/server";
import { openDatabase } from "../src/store/database";
import { StoryRepository } from "../src/story/repository";

function createOfflineAdventureModel(): JsonModel {
  return async <T>(request: ModelRequest<T>): Promise<T> => {
    if (request.purpose === "director") {
      const input = request.input as {
        cadenceReason?: string;
        trigger?: string;
        eligibleEvents?: Array<{ id: string; actorIds: string[] }>;
      };
      if (input.cadenceReason) {
        return {
          eventIds: [],
          awakenCharacterIds: [],
          relocations: [],
          characterDirections: [],
          directorNotes: "本地离线试玩模式：维持探索节奏。",
        } as T;
      }
      const first = input.eligibleEvents?.[0];
      return {
        eventIds: first ? [first.id] : [],
        awakenCharacterIds: first?.actorIds ?? [],
        reasonCode: input.trigger ?? "none",
      } as T;
    }

    const input = request.input as {
      character: { id: string; name: string; profile: string };
      memories: Array<{ summary: string }>;
      playerAction?: { type: string; text?: string };
    };
    const spoken = input.playerAction?.text?.trim() ?? "";
    const matchedMemory =
      spoken.length > 0
        ? input.memories.find((m) =>
            [...spoken].some(
              (ch) => ch.trim().length > 0 && m.summary.includes(ch),
            ),
          )
        : undefined;
    const primaryHint = matchedMemory?.summary ?? input.memories[0]?.summary;
    const replyByCharacter: Record<string, string> = {
      su_wan:
        primaryHint ??
        "欢迎来到琥珀酒馆。若要去低语林地深处，别忘了带走吧台边的余烬提灯。",
      smith_zhou:
        primaryHint ??
        "集市冷清得很。桌上的羊皮舆图和传音铜铃你要用就拿去，真想查灰湖暗门就往北边水磨坊找找。",
      lu_yuan:
        primaryHint ??
        "北门之外雾气太重，旧钟楼这几日夜里总无故鸣响，你自己多加小心。",
      hermit_mo:
        primaryHint ??
        "你能提灯寻到荒野星坛，说明与星印有缘。带上星辉印章去灰湖码头下的沉湖地窖吧。",
    };
    return {
      characterId: input.character.id,
      speech:
        replyByCharacter[input.character.id] ??
        `${input.character.name}微微颔首：“我只知道自己亲眼所见之事。”`,
    } as T;
  };
}

const storyRoot = process.env.STORY_ROOT ?? "stories/ashen-frontier";
const databasePath = process.env.DATABASE_PATH ?? "data/ashen-frontier.sqlite";
const port = Number(process.env.PORT ?? 8787);
await mkdir(dirname(databasePath), { recursive: true });

const hasRealModel =
  Boolean(process.env.LLM_BASE_URL) &&
  Boolean(process.env.LLM_API_KEY) &&
  Boolean(process.env.LLM_MODEL);

const model: JsonModel = hasRealModel
  ? (await import("../src/ai/call-json")).callJson
  : createOfflineAdventureModel();

const story = await StoryRepository.open(storyRoot);
Bun.serve({
  port,
  fetch: createHandler({
    db: openDatabase(databasePath),
    story,
    model,
    metricsSink: writeTurnMetrics,
    assetSigningSecret: process.env.ASSET_SIGNING_SECRET,
  }),
});

console.log(
  `[Ghost Scene] 《${story.manifest.title}》已启动：http://localhost:${port}（模式：${hasRealModel ? "真实大模型" : "本地离线试玩"}）`,
);
