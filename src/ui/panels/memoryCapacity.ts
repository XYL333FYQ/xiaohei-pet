/** 和 Rust 端 memory.rs 的 MAX_STORED_MEMORIES 保持一致。 */
export const MAX_STORED_MEMORIES = 300;
/** 剩余不到这么多条时，记忆页提前提醒“快满了”。 */
export const MEMORY_NEAR_FULL_MARGIN = 30;

export interface MemoryCapacityInfo {
  /** 例如“已记住 12 / 300 条” */
  count: string;
  /** 快满或已满时的说明；平时为空 */
  warning: string | null;
}

export function memoryCapacityInfo(total: number): MemoryCapacityInfo {
  const n = Math.max(0, Math.floor(Number.isFinite(total) ? total : 0));
  const count = `已记住 ${n} / ${MAX_STORED_MEMORIES} 条`;
  if (n < MAX_STORED_MEMORIES - MEMORY_NEAR_FULL_MARGIN) return { count, warning: null };
  const lead = n >= MAX_STORED_MEMORIES ? '记忆已经满了' : '记忆快满了';
  return {
    count,
    warning: `${lead}：再记新的时，会先删掉小黑自己从聊天里记下、最少用到的旧记忆；你亲手添加或改过的会留到最后。想保住哪条，可以点铅笔改一下它。`,
  };
}
