export interface TurnMetrics {
  affectedCharacterIds: string[];
  memoryIdsByCharacter: Record<string, string[]>;
  retrievedMemoryIdsByCharacter: Record<string, string[]>;
  storyChunksRead: string[];
  modelCalls: Array<{
    purpose: "director" | "npc";
    characterId?: string;
    inputBytes: number;
    durationMs: number;
  }>;
  rejectedProposals: Array<{
    source: "director" | "npc";
    code: string;
  }>;
  totalDurationMs: number;
}

export type TurnMetricsSink = (
  metrics: TurnMetrics,
) => void | Promise<void>;
