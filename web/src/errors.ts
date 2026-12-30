const ERROR_MESSAGES: Record<string, string> = {
  MODEL_UNAVAILABLE: "模型服务暂时超时或不可用，请稍后重试",
  MODEL_FAILURE: "模型输出校验未通过，本回合已安全回滚，请重试",
  RATE_LIMITED: "请求过于频繁，请稍后再试",
  STORY_MISMATCH: "当前存档与故事版本不一致",
  RUN_MISMATCH: "当前游戏进度已更新，请重新同步",
  TURN_CONFLICT: "回合状态已变更，已自动同步最新画面",
  GAME_ALREADY_ENDED: "故事已抵达结局，无法继续行动",
  INVENTORY_UNAVAILABLE: "当前故事未启用背包系统",
  ITEM_NOT_IN_INVENTORY: "该物品不在随身背包中",
  ITEM_MISMATCH: "载入的道具与所选道具不符，请重试",
  TARGET_NOT_ACCESSIBLE: "目前无法查看该目标",
  ITEM_NOT_VISIBLE: "当前场景找不到该物品",
  ITEM_ARCHIVE_UNAVAILABLE: "该道具不支持资料检索",
  ITEM_COMMUNICATOR_UNAVAILABLE: "该道具不支持远程联络",
  EMPTY_SEARCH_QUERY: "请输入要检索的关键词",
  SEARCH_QUERY_TOO_LONG: "检索关键词过长",
  EMPTY_MESSAGE_TEXT: "请输入要发送的内容",
  PHONE_UNAVAILABLE: "当前故事未启用该联络功能",
  CHARACTER_NOT_PRESENT: "该角色目前不在此处",
  UNKNOWN_OR_UNREACHABLE_LOCATION: "无法直接前往该地点",
  REQUEST_FAILED: "网络请求失败，请检查连接后重试",
};

export function formatErrorMessage(code: string): string {
  const friendly = ERROR_MESSAGES[code];
  return friendly ? `${friendly}（${code}）` : code;
}
