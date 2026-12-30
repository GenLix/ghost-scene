import type {
  CharacterDirection,
  EntityLedgerEntry,
  MemoryRecord,
  RelationshipMap,
  RunSnapshot,
  TurnResult,
  WorldLogEntry,
} from "../contracts";
import type { StoryRepository } from "../story/repository";
import type {
  RestartRequest,
  RunEngineState,
  RunRandomState,
  TurnCommitProjection,
} from "./runs";

export interface AppendWorldLogInput {
  runId: string;
  turn: number;
  actionType: string;
  locationId: string;
  summary: string;
  details?: Record<string, unknown>;
}

export interface MemoryRetrievalOptions {
  runId: string;
  characterId: string;
  tags: string[];
  locationId: string;
  queryText?: string;
  limit: number;
}

export interface CompactionOptions {
  threshold?: number;
  keepRecent?: number;
}

export interface CompactionResult {
  archivedCount: number;
  summaryId?: string;
}

export interface GameStore {
  getCurrentRunMeta(installationId: string): {
    id: string;
    turn: number;
    storyId: string;
    storyVersion: string;
  } | undefined;
  getRunMetaById(runId: string): {
    id: string;
    turn: number;
    storyId: string;
    storyVersion: string;
  } | undefined;
  getOrCreateRun(
    installationId: string,
    story: StoryRepository,
    randomSeed?: number,
  ): Promise<RunSnapshot>;
  restartRun(
    installationId: string,
    story: StoryRepository,
    request: RestartRequest,
    randomSeed?: number,
  ): Promise<RunSnapshot>;
  loadRun(runId: string): RunSnapshot;
  loadPlayerRelationships(runId: string): RelationshipMap;
  loadRunEngineState(runId: string): RunEngineState;
  loadRunRandomState(runId: string): RunRandomState;
  loadDiscoveries(
    runId: string,
    kind: "location" | "beat" | "event" | "page",
  ): Set<string>;
  loadCommittedRequest(runId: string, requestId: string): TurnResult | undefined;
  loadLatestTurnResult(runId: string, expectedTurn: number): TurnResult | undefined;
  loadCommittedTurns(runId: string): TurnResult[];
  loadCommunicationTurns(runId: string): TurnResult[];
  loadRecentNarratives(runId: string): Pick<TurnResult, "turn" | "narrative">[];
  commitTurn(
    runId: string,
    requestId: string,
    expectedTurn: number,
    result: TurnResult,
    projection?: TurnCommitProjection,
    story?: StoryRepository,
  ): TurnResult;
  insertMemories(runId: string, memories: MemoryRecord[]): void;
  retrieveMemories(query: MemoryRetrievalOptions): MemoryRecord[];
  compactCharacterMemories(
    runId: string,
    characterId: string,
    currentTurn: number,
    options?: CompactionOptions,
  ): CompactionResult;
  appendWorldLog(input: AppendWorldLogInput): WorldLogEntry;
  listWorldLogSince(
    runId: string,
    afterSeq: number,
    limit?: number,
    order?: "asc" | "desc",
  ): WorldLogEntry[];
  latestWorldLogSeq(runId: string): number;
  setCharacterDirection(runId: string, direction: CharacterDirection): void;
  getActiveCharacterDirection(
    runId: string,
    characterId: string,
    currentTurn: number,
  ): CharacterDirection | undefined;
  listActiveCharacterDirections(
    runId: string,
    currentTurn: number,
  ): CharacterDirection[];
  upsertEntityLedger(runId: string, entry: EntityLedgerEntry): void;
  listEntityLedger(runId: string, characterId: string): EntityLedgerEntry[];
}
