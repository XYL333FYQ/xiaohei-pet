import { describe, expect, it } from 'vitest';
import { guideSteps } from '../src/ui/panels/shared';
import { PET_GESTURE_HINT_MORE } from '../src/ui/petGestureHint';

describe('入门引导写成大白话（体验找茬 大12、中18）', () => {
  it('快捷键从设置里读，改了快捷键引导也跟着变；没快捷键就只说双击', () => {
    const withKey = guideSteps({ chat: 'Ctrl+Alt+Shift+C' }).map((s) => s.text).join('');
    expect(withKey).toContain('Ctrl+Alt+Shift+C');
    expect(withKey).not.toContain('Alt+C，');
    const noKey = guideSteps({ chat: null }).map((s) => s.text).join('');
    expect(noKey).toContain('双击小黑就能聊天');
  });

  it('每一步只讲一两件事，不出现术语', () => {
    for (const step of guideSteps({ chat: 'Ctrl+Alt+Shift+C' })) {
      expect(step.text.split('。').filter(Boolean).length).toBeLessThanOrEqual(2);
      for (const jargon of ['胶囊', '温柔静默', '模型 ID', '编舞', 'OpenAI', '接口']) {
        expect(step.text).not.toContain(jargon);
      }
    }
  });

  it('摸头的说法和鼠标悬停提示一致；提示里不再讲调音量', () => {
    const text = guideSteps().map((s) => s.text).join('');
    expect(text).toContain('在她头上来回晃，就是摸头');
    expect(PET_GESTURE_HINT_MORE).toContain('头上来回晃鼠标就是摸头');
    expect(PET_GESTURE_HINT_MORE).not.toContain('音量');
    expect(text).toContain('右键 → 更多 → 入门引导');
  });
});
