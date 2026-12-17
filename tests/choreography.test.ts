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
    const timeline = new Choreography({
      attendImage, move,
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

  });
  it('overlaps independent tracks and skips arrival-dependent gestures when the ledge disappears', async () => {
    let resolve!: (result: 'target_lost') => void;
    const move = vi.fn(() => new Promise<'target_lost'>(done => { resolve = done; }));
    const speak = vi.fn();
    const pose = vi.fn();
    const heixiu = vi.fn();
    const timeline = new Choreography({ move, speak, applyPose: pose, heixiu, playAnimation: vi.fn(), reset: vi.fn() });
    timeline.start({ motion_plan: { version: 2, cues: [
      { id: 'land', start_ms: 0, duration_ms: 200, kind: 'jump', target_id: 'floor-1' },
      { id: 'line', start_ms: 0, duration_ms: 200, kind: 'say', text: '来了' },
      { id: 'wave', after: 'land', start_ms: 0, duration_ms: 300, kind: 'gesture', side: 'left', gesture: 'wave' },
      { id: 'sign', start_ms: 100, duration_ms: 300, kind: 'heixiu', count: 2, sign_text: '小心' },
    ] } });
    expect(move).toHaveBeenCalledOnce();
    // 云端给的 200ms 来不及看清，气泡至少停留到能读完（短句 1.8 秒）
    expect(speak).toHaveBeenCalledExactlyOnceWith('来了', 1.8);
    timeline.step(0.1);
    expect(heixiu).toHaveBeenCalledExactlyOnceWith({ count: 2, sign_text: '小心' });
    resolve('target_lost');
    await Promise.resolve();
    timeline.step(0.2);
    timeline.step(0.2);
    expect(pose).not.toHaveBeenCalled();
    // 话还没说完，演出等气泡读完再收尾
    expect(timeline.running).toBe(true);
    for (let i = 0; i < 8; i++) timeline.step(0.2);
    expect(timeline.running).toBe(false);
  });

  it('tells reset whether the show ended by itself or was cut short', () => {
    const reset = vi.fn();
    const timeline = new Choreography({ move: vi.fn(), speak: vi.fn(), applyPose: vi.fn(), playAnimation: vi.fn(), reset });
    timeline.start({ speech: '你好', motion_plan: { version: 2, cues: [{ id: 'p', start_ms: 0, duration_ms: 200, kind: 'pose', pose: { nod: 4 } }] } });
    for (let i = 0; i < 12; i++) timeline.step(0.2);
    expect(reset).toHaveBeenLastCalledWith(true);
    timeline.start({ speech: '再见', motion_plan: { version: 2, cues: [{ id: 'p', start_ms: 0, duration_ms: 200, kind: 'pose', pose: { nod: 4 } }] } });
    timeline.cancel();
    expect(reset).toHaveBeenLastCalledWith(false);
  });

  it('keeps a say bubble up long enough to read, however short the cue', () => {
    const long = '今天的任务我都帮你记下来了，下午三点提醒你开会，别忘了先把周报发给组长哦。';
    const plan = parseMotionPlan({ motion_plan: { version: 2, cues: [
      { id: 'a', start_ms: 0, duration_ms: 500, kind: 'say', text: long },
      { id: 'b', start_ms: 0, duration_ms: 6000, kind: 'say', text: '好' },
      { id: 'c', start_ms: 0, duration_ms: 300, kind: 'heixiu', count: 2, sign_text: '小心' },
      { id: 'd', start_ms: 0, duration_ms: 300, kind: 'heixiu', count: 1 },
    ] } });
    const [a, b, c, d] = plan!.cues!.map(cue => cue.step as { seconds: number });
    expect(a.seconds).toBeCloseTo(long.length * 0.075, 5);
    expect(b.seconds).toBe(6);
    // 小黑咻举的牌子同样要留够看清的时间；不举牌时照原时长
    expect(c.seconds).toBe(1.8);
    expect(d.seconds).toBe(0.3);
    const signed = parseMotionPlan({ motion_plan: { version: 2, cues: [
      { id: 's', start_ms: 0, duration_ms: 2000, kind: 'heixiu', count: 1, sign_text: '**加油**' },
    ] } });
    expect((signed!.cues![0].step as { input: { sign_text?: string } }).input.sign_text).toBe('加油');
  });

  it('parses and schedules registered VRMA clips, dance durations, and rejects unknown clips', () => {
    const plan = parseMotionPlan({
      clip: 'greet',
      steps: [
        { kind: 'clip', clip: '../../evil_clip', seconds: 3 },
        { kind: 'clip', clip: 'dance_groove', seconds: 10 },
        { kind: 'play', anim: 'dance_cheer', seconds: 8 },
      ],
    });
    expect(plan?.initialClip).toBe('greet');
    expect(plan?.steps).toEqual([
      { kind: 'clip', clip: 'dance_groove', loop: undefined, seconds: 10 },
      { kind: 'clip', clip: 'dance_cheer', seconds: 8 },
    ]);

    const playClip = vi.fn();
    const release = vi.fn();
    const reset = vi.fn();
    const heixiu = vi.fn();
    const timeline = new Choreography({
      move: vi.fn().mockResolvedValue(true),
      speak: vi.fn(),
      applyPose: vi.fn(),
      playAnimation: vi.fn(),
      playClip,
      heixiu,
      release,
      reset,
    });

    expect(
      timeline.start({
        motion_plan: {
          version: 2,
          cues: [
            { id: 'd1', kind: 'clip', clip: 'dance_step', start_ms: 0, duration_ms: 8000 },
            { id: 'd2', after: 'd1', kind: 'clip', clip: 'dance_cheer', start_ms: 8000, duration_ms: 5000 },
            { id: 'crew', kind: 'heixiu', count: 2, sign_text: '♪~', start_ms: 0, duration_ms: 3000 },
          ],
        },
      })
    ).toBe(true);

    expect(playClip).toHaveBeenCalledWith('dance_step', { loop: undefined });
    expect(heixiu).toHaveBeenCalledWith({ count: 2, sign_text: '♪~' });

    // Step through 8s for d1 completion + start d2
    for (let i = 0; i < 42; i++) {
      timeline.step(0.2);
    }
    expect(release).toHaveBeenCalledWith('base');
    expect(playClip).toHaveBeenCalledWith('dance_cheer', { loop: undefined });

    timeline.cancel();
    expect(reset).toHaveBeenCalled();
  });
});


it('uses the open side when the desktop inset would clamp a jump back onto the ledge', async () => {
  const {moveToTarget} = await import('../src/scene/moveToTarget');
  const ledge = { id: 'ledge', kind: 'window', title: 'Ledge', left: 1829, right: 2491, y: 1018 } as const;
  const floor = { id: 'floor', kind: 'floor', title: 'Floor', left: 0, right: 2560, y: 1528 } as const;
  let support = ledge.id as string;
  const move = vi.fn(async (kind: string, id: string) => {
    if (kind === 'jump') support = id;
    return 'arrived' as const;
  });
  const outcome = await moveToTarget({
    scene: async () => ({targets: [ledge,floor], x: 2447, y: support === ledge.id ? ledge.y : floor.y, phase: 'idle', support_id: support}),
    move,
  }, 'jump', floor.id, new AbortController().signal, true);
  expect(outcome).toBe('arrived');
  expect(move.mock.calls).toEqual([['walk', 'ledge', expect.any(AbortSignal),1855], ['jump','floor',expect.any(AbortSignal),1765]]);
});
