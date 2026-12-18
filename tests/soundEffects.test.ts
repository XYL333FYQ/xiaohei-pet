import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  INTERACTION_SOUND_LABELS,
  SOUND_MUTED_STORAGE_KEY,
  interactionSoundDescription,
  disposeSoundEffects,
  isSoundMuted,
  playInteractionSound,
  setSoundMuted,
} from '../src/scene/soundEffects';

function createStorageMock() {
  const store = new Map<string, string>();
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, val: string) => store.set(key, val),
    removeItem: (key: string) => store.delete(key),
  };
}

function createAudioContextMock() {
  const peakGains: number[] = [];
  const close = vi.fn().mockResolvedValue(undefined);
  const resume = vi.fn().mockResolvedValue(undefined);

  class FakeAudioContext {
    state: AudioContextState = 'running';
    currentTime = 1.0;
    destination = {} as AudioDestinationNode;
    close = close;
    resume = resume;

    createOscillator() {
      return {
        type: 'sine',
        frequency: {
          setValueAtTime: vi.fn(),
          exponentialRampToValueAtTime: vi.fn(),
        },
        connect: vi.fn(),
        disconnect: vi.fn(),
        start: vi.fn(),
        stop: vi.fn(),
        onended: null as (() => void) | null,
      };
    }

    createGain() {
      return {
        gain: {
          setValueAtTime: vi.fn(),
          linearRampToValueAtTime: vi.fn((val: number) => {
            peakGains.push(val);
          }),
          exponentialRampToValueAtTime: vi.fn(),
        },
        connect: vi.fn(),
        disconnect: vi.fn(),
      };
    }
  }

  return { FakeAudioContext, peakGains, close, resume };
}

afterEach(() => {
  disposeSoundEffects();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('soundEffects', () => {
  it('synthesizes subtle sounds via Web Audio API and respects mute preference', () => {
    const storage = createStorageMock();
    const audio = createAudioContextMock();
    vi.stubGlobal('localStorage', storage);
    vi.stubGlobal('AudioContext', audio.FakeAudioContext);

    expect(isSoundMuted()).toBe(false);
    expect(playInteractionSound('greet')).toBe(true);
    expect(playInteractionSound('pet')).toBe(true);
    expect(playInteractionSound('portal')).toBe(true);
    expect(playInteractionSound('bonk')).toBe(true);

    // 所有合成音增益保持极轻克制（<= 0.05）
    expect(audio.peakGains.length).toBeGreaterThanOrEqual(8);
    for (const gain of audio.peakGains) {
      expect(gain).toBeGreaterThan(0);
      expect(gain).toBeLessThanOrEqual(0.05);
    }

    // 同一类型短间隔内节流防止嘈杂
    expect(playInteractionSound('greet')).toBe(false);

    // 静音开关持久生效并阻断播放
    setSoundMuted(true);
    expect(isSoundMuted()).toBe(true);
    expect(storage.getItem(SOUND_MUTED_STORAGE_KEY)).toBe('true');
    expect(playInteractionSound('portal')).toBe(false);

    setSoundMuted(false);
    expect(isSoundMuted()).toBe(false);
  });

  it('degrades gracefully when Web Audio API is unavailable', () => {
    vi.stubGlobal('localStorage', createStorageMock());
    vi.stubGlobal('AudioContext', undefined);
    expect(playInteractionSound('greet')).toBe(false);
  });
});

describe('interaction sound description', () => {
  it('lists every sound kind the toggle controls, the stun bonk included', () => {
    const kinds = ['greet', 'pet', 'portal', 'bonk'] as const;
    for (const kind of kinds) {
      expect(INTERACTION_SOUND_LABELS[kind]).toBeTruthy();
      expect(interactionSoundDescription()).toContain(INTERACTION_SOUND_LABELS[kind]);
    }
    expect(interactionSoundDescription()).toContain('咚');
  });
});
