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
/**
 * 没设置过时默认用的信号：不含“前台应用与标题”。
 * 窗口标题里常有文件名、网页标题、聊天对象，默认不发给云端，也不因切换窗口而开口。
 */
export const DEFAULT_SIGNALS: readonly CompanionSignal[] = ['music', 'power', 'idle'];

export interface CompanionPreferences {
  mode: 'events' | 'occasional' | 'manual';
  capture: 'explicit' | 'events' | 'continuous';
  watching: boolean;
  effects: 'performance' | 'open' | 'files';
  signals: CompanionSignal[];
  sharing?: CompanionSignal[];
}

export interface DesktopContext {
  app_name?: string;
  window_title?: string;
  track?: string;
  music_playing: boolean;
  music_position_seconds?: number;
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
  watch_epoch?: number;
  remember?: boolean;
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
  /** 陪看截了图、但发给云端失败时调用（Key 不对、没网、额度用完等），让小黑说一声，别悄悄没反应。 */
  onWatchError?(error: unknown): void;
}

export function normalizeCompanionPreferences(value: unknown): CompanionPreferences {
  const data = value && typeof value === 'object' ? value as Partial<CompanionPreferences> : {};
  return {
    // 默认“有事回应”：开箱就会偶尔说句话；没填 Key 时云端请求直接空回，不会报错
    mode: data.mode === 'manual' || data.mode === 'occasional' ? data.mode : 'events',
    capture: data.capture === 'events' || data.capture === 'continuous' ? data.capture : 'explicit',
    watching: false,
    sharing: Array.isArray(data.sharing) ? SIGNALS.filter(key=>data.sharing?.includes(key)) : [...DEFAULT_SIGNALS],
    effects: data.effects === 'open' || data.effects === 'files' ? data.effects : 'performance',
    signals: Array.isArray(data.signals)
      ? SIGNALS.filter(signal => data.signals?.includes(signal))
      : [...DEFAULT_SIGNALS],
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
  private readonly events = new Map<string,number>();
  private readonly recent = new Map<string,number>();
  private presence = { watch: 'off', epoch: 0, quiet: false };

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
        listen<typeof this.presence>('evt_presence_changed', ({payload}) => this.setPresence(payload)).then(own),
      ]);
      const [initial,status] = await Promise.all([invoke<DesktopContext>('cmd_desktop_context'),invoke<typeof this.presence>('cmd_presence_status')]);
      if (status && !this.disposed && status.epoch >= this.presence.epoch) this.setPresence(status);
      if (this.disposed) return;
      if (!this.context) this.observe(initial);
      this.interval = window.setInterval(() => this.checkTimers(), 5_000);
    } catch (error) {
      this.options.onError?.(error);
    }
  }

  configure(preferences: CompanionPreferences): void {
    this.preferences = normalizeCompanionPreferences(preferences);
    this.invalidate();
  }

  setPresence(value: typeof this.presence): void {
    if (value.epoch < this.presence.epoch) return;
    const prior = this.presence;
    this.presence = value;
    if (prior.epoch === value.epoch && prior.quiet === value.quiet && prior.watch === value.watch) return;
    this.invalidate();
    if (value.watch === 'active' && !value.quiet) {
      this.nextWatchReaction = Date.now() + WATCH_REACTION_MS;
      this.enqueue('watch');
    }
  }

  interruptAmbient(): void { this.invalidate(); }

  observe(context: DesktopContext): void {
    if (this.disposed) return;
    const previous = this.context;
    this.context = context;
    if (!previous || !this.allowed() || !this.options.isVisible() || this.preferences.mode === 'manual') return;
    const signals = this.preferences.signals;
    if (signals.includes('music') && context.music_playing &&
      (!previous.music_playing || previous.track !== context.track)) this.enqueue('music');
    if (signals.includes('focus') && context.window_title &&
      (previous.app_name !== context.app_name || !previous.window_title)) this.enqueue('focus');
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
    return !this.disposed && !this.presence.quiet &&
      ((this.preferences.mode !== 'manual' && this.options.isVisible()) || this.presence.watch === 'active');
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
    // 系统时间被往回调过：下次开口的时间不能停在“未来”，不然会安静好几个小时
    this.nextWatchReaction = Math.min(this.nextWatchReaction, now + WATCH_REACTION_MS);
    this.nextQuietReaction = Math.min(this.nextQuietReaction, now + IDLE_REACTION_MS);
    if (this.presence.watch === 'active' && now >= this.nextWatchReaction) {
      this.nextWatchReaction = now + WATCH_REACTION_MS;
      this.enqueue('watch');
    } else if (this.options.isVisible() && this.preferences.mode === 'occasional' && now >= this.nextQuietReaction) {
      this.nextQuietReaction = now + IDLE_REACTION_MS;
      this.enqueue('occasional');
    }
  }

  private enqueue(event: string): void {
    if (!this.allowed()) return;
    const now=Date.now();
    if (event !== 'watch') {
      const c=this.context;
      const signature=JSON.stringify([event,event==='music'?c?.track:event==='focus'?c?.app_name:event==='power'?[c?.charging,(c?.battery_percent??100)<=20]:null]);
      for (const [key,at] of this.recent) if(Math.abs(now-at)>300_000) this.recent.delete(key);
      if(this.recent.has(signature)) return;
      this.recent.set(signature,now);
    }
    this.events.set(event,now);
    this.schedule();
  }

  private schedule(): void {
    if (this.timeout !== undefined || this.waiting || !this.allowed() || this.events.size === 0) return;
    const delay = Math.max(COALESCE_MS, Math.min(COOLDOWN_MS, this.previousSent + COOLDOWN_MS - Date.now()));
    this.timeout = window.setTimeout(() => {
      this.timeout = undefined;
      void this.flush();
    }, delay);
  }

  private async flush(): Promise<void> {
    if (!this.allowed() || this.waiting || this.events.size === 0) return;
    const keys=[...this.events].filter(([,at])=>Date.now()-at<75_000).map(([key])=>key);
    const event=keys.join(', ');
    this.events.clear();
    if (!event) return;
    const version = this.version;
    this.waiting = true;

    const snapshot = this.context;
    const {epoch,watch}=this.presence;
    const sharing=this.preferences.sharing ?? DEFAULT_SIGNALS;
    let sentFrame=false;
    try {
      const wantsFrame=keys.includes('watch') && watch==='active';
      const takeFrame=this.options.capture ?? (()=>invoke<DesktopCapture | undefined>('cmd_watch_frame',{epoch}));
      const [rawScene,screenshot]=await Promise.all([
        this.options.getScene(),
        wantsFrame ? takeFrame().catch(()=>undefined) : undefined,
      ]);
      if(version!==this.version || !this.allowed() || (!screenshot && keys.every(k=>k==='watch'))) return;
      const scene=rawScene && typeof rawScene==='object' ? {...rawScene} : undefined;
      if(scene && 'targets' in scene && Array.isArray(scene.targets) && !sharing.includes('focus')){
        scene.targets=scene.targets.map(({id,kind,left,right,y})=>({id,kind,left,right,y}));
      }
      const context:PlanContext={
        event,scene, remember: allowRemember(),
        ...(sharing.includes('focus')?{app_name:snapshot?.app_name,window_title:snapshot?.window_title}:{}),
        ...(sharing.includes('music')?{music_playing:snapshot?.music_playing,track:snapshot?.track,music_position_seconds:snapshot?.music_position_seconds}:{}),
        ...(sharing.includes('power')?{battery_percent:snapshot?.battery_percent,charging:snapshot?.charging}:{}),
        ...(sharing.includes('idle')?{idle_seconds:snapshot?.idle_seconds}:{}),
        ...(screenshot?{image:screenshot.image,watch_epoch:epoch,image_rect:{x:screenshot.x,y:screenshot.y,width:screenshot.width,height:screenshot.height}}:{}),
      };
      this.previousSent=Date.now();
      sentFrame=Boolean(screenshot);
      const request = this.options.request ??
        (payload => invoke<AmbientReply>('cmd_ambient_plan', { context: payload }));
      const result = await request(context);
      if (version !== this.version || !this.allowed()) return;
      if (screenshot && result.speech && !this.options.request) {
        void invoke('cmd_watch_comment',{epoch,comment:result.speech}).catch(()=>undefined);
      }
      if (this.options.isVisible() && (result.action || result.speech)) {
        this.options.onReply({
          ...result.action,
          speech: result.action?.speech ?? result.speech,
        });
      }
    } catch (error) {
      if (version === this.version && this.allowed()) {
        this.options.onError?.(error);
        if (sentFrame) this.options.onWatchError?.(error);
      }
    } finally {
      this.waiting = false;
      this.schedule();
    }
  }
}

function allowRemember(): boolean {
  try {return window.localStorage.getItem('xiaohei.remember-preferences') !== 'false';}
  catch {return false;}
}
