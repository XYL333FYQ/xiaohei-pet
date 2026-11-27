import { describe, expect, it, vi } from 'vitest';
import { Choreography, parseMotionPlan } from '../src/scene/choreography';

describe('cloud choreography', () => {
  it('bounds steps, speech, durations and movement identifiers', () => {
    const plan = parseMotionPlan({
      speech: '啊'.repeat(500),
      steps: [
        { kind: 'play', anim: 'unknown' },
        { kind: 'walk', target_id: 'window-17', seconds: 900 },
        { kind: 'jump', target_id: 'C:/outside path' },
        { kind: 'effect', effect: { kind: 'file_task', text: '  整理文档  ' } },
        { kind: 'pose', pose: { right_wrist: { pitch: 999 } } },
      ],
    });
    expect(plan?.speech).toHaveLength(320);
    expect(plan?.steps).toEqual([
      { kind: 'walk', targetId: 'window-17', seconds: 6 },
      { kind: 'effect', effect: { kind: 'file_task', text: '整理文档' }, seconds: 0.25 },
      { kind: 'pose', pose: expect.objectContaining({ right_wrist: { pitch: 35, yaw: 0, roll: 0 } }), seconds: 0.7 },
    ]);
  });

  it('runs timed poses in order, waits for native movement and aborts stale work', async () => {
    const applyPose = vi.fn();
    const playAnimation = vi.fn();
    const reset = vi.fn();
    let release!: (result: boolean) => void;
    const move = vi.fn(() => new Promise<boolean>((resolve) => { release = resolve; }));
    const timeline = new Choreography({ applyPose, playAnimation, speak: vi.fn(), move, reset });
    expect(timeline.start({
      steps: [
        { kind: 'gesture', side: 'right', gesture: 'wave', seconds: 0.2 },
        { kind: 'walk', target_id: 'window-17', seconds: 0.2 },
        { kind: 'play', anim: 'sit', seconds: 0.3 },
      ],
    })).toBe(true);
    expect(applyPose.mock.lastCall?.[0]).toMatchObject({ right_arm: 'wave' });
    timeline.step(0.1);
    timeline.step(0.1);
    expect(move).toHaveBeenCalledWith('walk', 'window-17', expect.any(AbortSignal));
    timeline.step(0.2);
    expect(playAnimation).not.toHaveBeenCalledWith('sit');
    const signal = move.mock.calls[0] as unknown as [string, string, AbortSignal];
    timeline.cancel();
    expect(signal[2].aborted).toBe(true);
    release(true);
    await Promise.resolve();
    timeline.step(0.1);
    expect(playAnimation).not.toHaveBeenCalledWith('sit');
    expect(reset).toHaveBeenCalledTimes(1);
  });

  it('uses top-level pose and speech from the existing action format', () => {
    const plan = parseMotionPlan({ speech: '你好', base_anim: 'idle', pose: { nod: 15 } });
    expect(plan?.speech).toBe('你好');
    expect(plan?.initialAnimation).toBe('idle');
    expect(plan?.initialPose).toMatchObject({ nod: 15 });
  });

  it('validates screen coordinates and dispatches image steps through the pose-only callback', async () => {
    const attendImage = vi.fn().mockResolvedValue(true);
    const move = vi.fn().mockResolvedValue(true);
    const effect = vi.fn().mockResolvedValue(true);
    const timeline = new Choreography({
      attendImage, move, effect,
      applyPose: vi.fn(), playAnimation: vi.fn(), speak: vi.fn(), reset: vi.fn(),
    });
    expect(timeline.start({
      steps: [
        { kind: 'point_at_image', screen_x: 500, screen_y: Number.POSITIVE_INFINITY },
        { kind: 'look_at_image', screen_x: 1_000_000, screen_y: 400 },
        { kind: 'look_at_image', screen_x: '90', screen_y: 400 },
        { kind: 'point_at_image', screen_x: -640.5, screen_y: 280, seconds: 0.2 },
        { kind: 'look_at_image', screen_x: -512, screen_y: 300, seconds: 0.2 },
      ],
    })).toBe(true);
    expect(attendImage).toHaveBeenCalledExactlyOnceWith(
      'point_at_image', { x: -640.5, y: 280 }, expect.any(AbortSignal)
    );
    await Promise.resolve();
    timeline.step(0.2);
    expect(attendImage).toHaveBeenNthCalledWith(
      2, 'look_at_image', { x: -512, y: 300 }, expect.any(AbortSignal)
    );
    expect(move).not.toHaveBeenCalled();
    expect(effect).not.toHaveBeenCalled();
  });
});
