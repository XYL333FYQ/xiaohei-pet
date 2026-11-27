import type { DesktopCapture, DesktopRect } from '../bridge/desktopBridge';
import { invoke } from '@tauri-apps/api/core';
import { emit, listen, type UnlistenFn } from '@tauri-apps/api/event';

const PREFERENCES_KEY = 'xiaohei.companion.v1';
const COALESCE_MS = 1_200;
const COOLDOWN_MS = 60_000;
const IDLE_REACTION_MS = 15 * 60_000;
const WATCH_REACTION_MS = 2 * 60_000;

const SIGNALS = ['music', 'focus', 'power', 'idle'] as const;
export type CompanionSignal = typeof SIGNALS[number];

export interface CompanionPreferences {
  mode: 'events' | 'occasional' | 'manual';
  capture: 'explicit' | 'events' | 'continuous';
  watching: boolean;
  effects: 'performance' | 'open' | 'files';
  signals: CompanionSignal[];
}

export interface DesktopContext {
  app_name?: string;
  window_title?: string;
  track?: string;
  music_playing: boolean;
  battery_percent?: number;
  charging?: boolean;
  idle_seconds: number;
}

interface PlanContext {
  event: string;
  app_name?: string;
  window_title?: string;
  track?: string;
  image?: string;
  image_rect?: DesktopRect;
  scene?: unknown;
}

interface AmbientReply {
  speech?: string;
  action?: Record<string, unknown>;
}

interface CompanionOptions {
  isVisible(): boolean;
  getScene(): unknown | Promise<unknown>;
  onReply(action: unknown): void;
  request?(context: PlanContext): Promise<AmbientReply>;
  capture?(): Promise<DesktopCapture | undefined>;
  onError?(error: unknown): void;
}

export function normalizeCompanionPreferences(value: unknown): CompanionPreferences {
  const data = value && typeof value === 'object' ? value as Partial<CompanionPreferences> : {};
  return {
    mode: data.mode === 'occasional' || data.mode === 'manual' ? data.mode : 'events',
    capture: data.capture === 'events' || data.capture === 'continuous' ? data.capture : 'explicit',
    watching: data.watching === true,
    effects: data.effects === 'open' || data.effects === 'files' ? data.effects : 'performance',
    signals: Array.isArray(data.signals)
      ? SIGNALS.filter(signal => data.signals?.includes(signal))
      : [...SIGNALS],
  };
}

export function readCompanionPreferences(): CompanionPreferences {
  try {
    return normalizeCompanionPreferences(JSON.parse(window.localStorage.getItem(PREFERENCES_KEY) ?? 'null'));
  } catch {
    return normalizeCompanionPreferences(undefined);
  }
}

export async function writeCompanionPreferences(preferences: CompanionPreferences): Promise<void> {
  const value = normalizeCompanionPreferences(preferences);
  window.localStorage.setItem(PREFERENCES_KEY, JSON.stringify({ ...value, watching: false }));
  await emit('evt_companion_preferences', value);
}

export class CompanionController {
  private preferences = readCompanionPreferences();
  private context: DesktopContext | undefined;
  private readonly events = new Set<string>();
  private timeout: number | undefined;
  private interval: number | undefined;
  private previousSent = Number.NEGATIVE_INFINITY;
  private nextQuietReaction = Date.now() + IDLE_REACTION_MS;
  private nextWatchReaction = Date.now() + WATCH_REACTION_MS;
  private waiting = false;
  private version = 0;
  private disposed = false;
  private started = false;
  private readonly unlisten: UnlistenFn[] = [];

  constructor(private readonly options: CompanionOptions) {}

  async start(): Promise<void> {
    if (this.started || this.disposed) return;
    this.started = true;
    const own = (dispose: UnlistenFn): void => {
      if (this.disposed) dispose();
      else this.unlisten.push(dispose);
    };
    try {
      await Promise.all([
        listen<DesktopContext>('evt_desktop_context', ({ payload }) => this.observe(payload)).then(own),
        listen<CompanionPreferences>('evt_companion_preferences', ({ payload }) => this.configure(payload)).then(own),
        listen('evt_companion_watch_stopped', () => {
          if (this.preferences.watching) this.configure({ ...this.preferences, watching: false });
        }).then(own),
      ]);
      const initial = await invoke<DesktopContext>('cmd_desktop_context');
      if (this.disposed) return;
      if (!this.context) this.observe(initial);
      this.interval = window.setInterval(() => this.checkTimers(), 15_000);
    } catch (error) {
      this.options.onError?.(error);
    }
  }

  configure(preferences: CompanionPreferences): void {
    const wasWatching = this.preferences.watching;
    this.preferences = normalizeCompanionPreferences(preferences);
    this.invalidate();
    if (!wasWatching && this.preferences.watching) {
      this.nextWatchReaction = Date.now() + WATCH_REACTION_MS;
      this.enqueue('watch_started');
    }
  }

  observe(context: DesktopContext): void {
    if (this.disposed) return;
    const previous = this.context;
    this.context = context;
    if (!previous || !this.allowed()) return;
    const signals = this.preferences.signals;
    if (signals.includes('music') && context.music_playing &&
      (!previous.music_playing || previous.track !== context.track)) this.enqueue('music');
    if (signals.includes('focus') && context.window_title &&
      (previous.app_name !== context.app_name || previous.window_title !== context.window_title)) this.enqueue('focus');
    const batteryBand = (value?: number): boolean => value !== undefined && value <= 20;
    if (signals.includes('power') && (
      (context.charging !== undefined && previous.charging !== context.charging) ||
      batteryBand(previous.battery_percent) !== batteryBand(context.battery_percent)
    )) this.enqueue('power');
    if (signals.includes('idle') && previous.idle_seconds < 15 * 60 && context.idle_seconds >= 15 * 60) {
      this.enqueue('idle');
    }
    this.checkTimers();
  }

  visibilityChanged(): void {
    if (!this.options.isVisible()) this.invalidate();
  }

  dispose(): void {
    this.disposed = true;
    this.invalidate();
    if (this.interval !== undefined) window.clearInterval(this.interval);
    for (const dispose of this.unlisten.splice(0)) dispose();
  }

  private allowed(): boolean {
    return !this.disposed && this.options.isVisible() &&
      (this.preferences.mode !== 'manual' || this.preferences.watching);
  }

  private invalidate(): void {
    this.version++;
    this.events.clear();
    if (this.timeout !== undefined) window.clearTimeout(this.timeout);
    this.timeout = undefined;
  }

  private checkTimers(): void {
    if (!this.allowed()) return;
    const now = Date.now();
    if ((this.preferences.watching || this.preferences.capture === 'continuous') && now >= this.nextWatchReaction) {
      this.nextWatchReaction = now + WATCH_REACTION_MS;
      this.enqueue('watch');
    } else if (this.preferences.mode === 'occasional' && now >= this.nextQuietReaction) {
      this.nextQuietReaction = now + IDLE_REACTION_MS;
      this.enqueue('occasional');
    }
  }

  private enqueue(event: string): void {
    if (!this.allowed()) return;
    this.events.add(event);
    this.schedule();
  }

  private schedule(): void {
    if (this.timeout !== undefined || this.waiting || !this.allowed() || this.events.size === 0) return;
    const delay = Math.max(COALESCE_MS, this.previousSent + COOLDOWN_MS - Date.now());
    this.timeout = window.setTimeout(() => {
      this.timeout = undefined;
      void this.flush();
    }, delay);
  }

  private async flush(): Promise<void> {
    if (!this.allowed() || this.waiting || this.events.size === 0) return;
    const event = [...this.events].join(', ');
    this.events.clear();
    const version = this.version;
    this.waiting = true;
    this.previousSent = Date.now();
    const snapshot = this.context;
    const { watching, capture, effects } = this.preferences;
    try {
      const includeScreen = watching || capture === 'continuous' ||
        (capture === 'events' && event !== 'occasional');
      const captureImage = this.options.capture ??
        (() => invoke<DesktopCapture>('cmd_capture_desktop', { target: { kind: 'active_window' } }));
      const [rawScene, screenshot] = await Promise.all([
        this.options.getScene(),
        includeScreen ? captureImage().catch(() => undefined) : undefined,
      ]);
      if (version !== this.version || !this.allowed()) return;
      const scene = rawScene && typeof rawScene === 'object'
        ? { ...rawScene, allowed_effects: effects }
        : { allowed_effects: effects };
      const context: PlanContext = {
        event, scene,
        ...(screenshot ? {
          image: screenshot.image,
          image_rect: { x: screenshot.x, y: screenshot.y, width: screenshot.width, height: screenshot.height },
        } : {}),
        app_name: snapshot?.app_name,
        window_title: snapshot?.window_title,
        track: snapshot?.music_playing ? snapshot.track : undefined,
      };
      const request = this.options.request ??
        (payload => invoke<AmbientReply>('cmd_ambient_plan', { context: payload }));
      const result = await request(context);
      if (version !== this.version || !this.allowed()) return;
      if (result.action || result.speech) {
        this.options.onReply({
          ...result.action,
          speech: result.action?.speech ?? result.speech,
        });
      }
    } catch (error) {
      if (version === this.version && this.allowed()) this.options.onError?.(error);
    } finally {
      this.waiting = false;
      this.schedule();
    }
  }
}
