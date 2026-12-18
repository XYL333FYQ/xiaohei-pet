import { afterEach, describe, expect, it, vi } from 'vitest';
import { CompanionController, normalizeCompanionPreferences } from '../src/scene/companion';

const BASE = { music_playing: false, idle_seconds: 0 };
const settle = () => Promise.resolve();

afterEach(() => vi.useRealTimers());

describe('desktop companion', () => {
  it('defaults to replying on events but keeps window titles private unless opted in', () => {
    expect(normalizeCompanionPreferences({ mode: 'nonsense', watching: true, capture: 'continuous' }))
      .toEqual({ mode: 'events', watching: false, sharing: ['music','power','idle'], capture: 'continuous', effects: 'performance', signals: ['music', 'power', 'idle'] });
    // 以前主动选过的设置原样保留
    expect(normalizeCompanionPreferences({ mode: 'manual', sharing: ['focus'], signals: ['focus'] }))
      .toMatchObject({ mode: 'manual', sharing: ['focus'], signals: ['focus'] });
  });

  it('does not send window titles or react to window switches by default', async () => {
    vi.useFakeTimers();
    const request = vi.fn(async () => ({}));
    const controller = new CompanionController({
      isVisible: () => true, getScene: () => ({ targets: [] }), onReply: vi.fn(), request,
    });
    controller.configure(normalizeCompanionPreferences(undefined));
    controller.observe(BASE);
    controller.observe({ ...BASE, app_name: 'WeChat', window_title: '和小王的聊天' });
    await vi.advanceTimersByTimeAsync(4000);
    expect(request).not.toHaveBeenCalled();
    controller.observe({ ...BASE, app_name: 'WeChat', window_title: '和小王的聊天', music_playing: true, track: '曲' });
    await vi.advanceTimersByTimeAsync(4000);
    expect(request).toHaveBeenCalledTimes(1);
    const sent = request.mock.calls[0] as unknown as [Record<string, unknown>];
    expect(sent[0].window_title).toBeUndefined();
    expect(sent[0].app_name).toBeUndefined();
    controller.dispose();
  });

  it('merges events, respects cooldown and ignores a result after hiding', async () => {
    vi.useFakeTimers();
    let visible = true;
    let done!: (value: { speech: string }) => void;
    const request = vi.fn(() => new Promise<{ speech: string }>(resolve => { done = resolve; }));
    const onReply = vi.fn();
    const controller = new CompanionController({
      isVisible: () => visible, getScene: () => ({ targets: [] }), onReply, request,
    });
    controller.configure(normalizeCompanionPreferences({ mode: 'events', signals: ['music', 'focus', 'power', 'idle'], sharing: ['music', 'focus', 'power', 'idle'] }));
    controller.observe(BASE);
    controller.observe({ ...BASE, music_playing: true, track: '曲' });
    controller.observe({ ...BASE, music_playing: true, track: '曲', window_title: '文档' });
    await vi.advanceTimersByTimeAsync(4000);
    expect(request).toHaveBeenCalledTimes(1);
    const sent = request.mock.calls[0] as unknown as [{ event: string; track: string }];
    expect(sent[0].track).toBe('曲');
    expect(sent[0].event).toContain('music');
    expect(sent[0].event).toContain('focus');
    visible = false;
    controller.visibilityChanged();
    done({ speech: '太迟了' });
    await settle();
    await settle();
    expect(onReply).not.toHaveBeenCalled();
    controller.dispose();
  });

  it('resumes after the model is unreachable', async () => {
    vi.useFakeTimers();
    const error = new Error('连接中断');
    const request = vi.fn()
      .mockRejectedValueOnce(error)
      .mockResolvedValueOnce({ speech: '我回来了' });
    const onReply = vi.fn();
    const onError = vi.fn();
    const controller = new CompanionController({
      isVisible: () => true, getScene: () => ({}), onReply, onError, request,
    });
    controller.configure(normalizeCompanionPreferences({ mode: 'events', signals: ['music', 'focus', 'power', 'idle'], sharing: ['music', 'focus', 'power', 'idle'] }));
    controller.observe(BASE);
    controller.observe({ ...BASE, music_playing: true, track: '本地播放' });
    await vi.advanceTimersByTimeAsync(1500);
    expect(onError).toHaveBeenCalledWith(error);
    expect(onReply).not.toHaveBeenCalled();
    controller.observe({ ...BASE, window_title: '测试窗口' });
    await vi.advanceTimersByTimeAsync(61_000);
    expect(request).toHaveBeenCalledTimes(2);
    expect(onReply).toHaveBeenCalledWith({ speech: '我回来了' });
    controller.dispose();
  });

  it('uses a screenshot only when the selected mode allows it', async () => {
    vi.useFakeTimers();
    const capture = vi.fn().mockResolvedValue({ image: 'data:image/jpeg;base64,abc', x: -80, y: 100, width: 320, height: 180 });
    const request = vi.fn().mockResolvedValue({ action: { base_anim: 'sit' }, speech: '看看' });
    const onReply = vi.fn();
    const controller = new CompanionController({
      isVisible: () => true, getScene: () => ({}), onReply, request, capture,
    });
    controller.configure(normalizeCompanionPreferences({ mode: 'events', signals: ['music', 'focus', 'power', 'idle'], sharing: ['music', 'focus', 'power', 'idle'] }));
    controller.observe(BASE);
    controller.observe({ ...BASE, music_playing: true });
    await vi.advanceTimersByTimeAsync(4000);
    expect(capture).not.toHaveBeenCalled();
    expect(onReply).toHaveBeenCalledWith({ base_anim: 'sit', speech: '看看' });
    controller.configure(normalizeCompanionPreferences({mode:'manual'}));
    controller.setPresence({watch:'active',epoch:5,quiet:false});
    await vi.advanceTimersByTimeAsync(61_000);
    expect(capture).toHaveBeenCalledOnce();
    expect(request).toHaveBeenLastCalledWith(expect.objectContaining({
      image: 'data:image/jpeg;base64,abc', image_rect: { x: -80, y: 100, width: 320, height: 180 },
    }));
    controller.dispose();
  });
  it('tells Xiaohei when a watch screenshot could not reach the cloud, but not for ordinary chatter', async () => {
    vi.useFakeTimers();
    const capture = vi.fn().mockResolvedValue({ image: 'data:image/jpeg;base64,abc', x: 0, y: 0, width: 320, height: 180 });
    const error = new Error('401 API Key 无效');
    const request = vi.fn().mockRejectedValue(error);
    const onWatchError = vi.fn();
    const onError = vi.fn();
    const controller = new CompanionController({
      isVisible: () => true, getScene: () => ({}), onReply: vi.fn(), onError, onWatchError, request, capture,
    });
    controller.configure(normalizeCompanionPreferences({ mode: 'events', signals: ['music', 'focus', 'power', 'idle'], sharing: ['music', 'focus', 'power', 'idle'] }));
    controller.observe(BASE);
    controller.observe({ ...BASE, music_playing: true });
    await vi.advanceTimersByTimeAsync(4000);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onWatchError).not.toHaveBeenCalled();

    controller.configure(normalizeCompanionPreferences({ mode: 'manual' }));
    controller.setPresence({ watch: 'active', epoch: 7, quiet: false });
    await vi.advanceTimersByTimeAsync(61_000);
    expect(capture).toHaveBeenCalledOnce();
    expect(onWatchError).toHaveBeenCalledWith(error);
    controller.dispose();
  });
});
