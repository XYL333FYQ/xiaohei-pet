import { describe, expect, it } from 'vitest';
import { MAX_STORED_MEMORIES, memoryCapacityInfo } from '../src/ui/panels/memoryCapacity';

describe('memoryCapacityInfo', () => {
  it('only shows the count while there is plenty of room', () => {
    expect(memoryCapacityInfo(12)).toEqual({ count: '已记住 12 / 300 条', warning: null });
    expect(memoryCapacityInfo(269).warning).toBeNull();
  });

  it('warns when close to the cap and says manual memories are kept longest', () => {
    const near = memoryCapacityInfo(270);
    expect(near.warning).toContain('记忆快满了');
    expect(near.warning).toContain('你亲手添加或改过的会留到最后');
  });

  it('says it is full at the cap and survives bad input', () => {
    expect(memoryCapacityInfo(MAX_STORED_MEMORIES).warning).toContain('记忆已经满了');
    expect(memoryCapacityInfo(Number.NaN).count).toBe('已记住 0 / 300 条');
  });
});
