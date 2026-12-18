import type { DesktopRect } from '../bridge/desktopBridge';

export const DEFAULT_DEEPSEEK_BASE_URL = 'https://api.deepseek.com';
export const DEEPSEEK_PRESET_MODELS = ['deepseek-flash', 'deepseek-v4-pro'] as const;

export interface CloudStatus {
  chat_configured: boolean;
  model: string;
  base_url?: string;
}

export interface SavedMemory {
  id: number;
  text: string;
  category?: string;
  importance?: number;
  hit_count?: number;
}

export interface OfficeSuggestion {
  title: string;
  prompt: string;
  reason?: string;
}

export interface ChatMessage {
  id: number;
  role: 'user' | 'assistant';
  text: string;
  reasoning?: string;
  office_suggestion?: OfficeSuggestion;
}

export interface Conversation {
  id: number;
  title: string;
}

export interface ChatHistory {
  conversation_id: number | null;
  messages: ChatMessage[];
}

export interface ChatReply {
  conversation_id: number;
  user: ChatMessage;
  assistant: ChatMessage;
  new_memories?: SavedMemory[];
  has_intent?: boolean;
  office_suggestion?: OfficeSuggestion;
}

export interface Attachment extends Partial<DesktopRect> {
  image: string;
}

export type PanelKind = 'settings' | 'history' | 'watch' | 'onboarding' | 'reminder';
export type SettingsTab = 'general' | 'cloud' | 'companion' | 'memory';

/**
 * 设置面板的页签和显示名。别处的提示文字（比如后端报错里的「去设置的『模型』」）
 * 要引用页签名时以这里为准，测试会扫描源码确认没写错。
 */
export const SETTINGS_TABS: ReadonlyArray<{ value: SettingsTab; label: string }> = [
  { value: 'general', label: '桌面' },
  { value: 'cloud', label: '模型' },
  { value: 'companion', label: '陪伴' },
  { value: 'memory', label: '记忆' },
];

export type PendingChatInput =
  | ({ kind: 'attachment' } & Attachment)
  | { kind: 'clipboard'; text: string }
  | { kind: 'settings' | 'onboarding' | 'watch' | 'reminder' };

export interface StreamChunk {
  turn_id: string;
  kind: 'speech' | 'reasoning';
  text: string;
}

export interface PresenceState {
  focus: 'auto' | 'quiet' | 'normal';
  quiet: boolean;
  watch: 'off' | 'active' | 'paused';
  scope: 'window' | 'app' | 'foreground';
  target: string;
  reason: string;
  epoch: number;
  comment?: string;
}

export interface WatchTarget {
  id: string;
  title: string;
  app: string;
}
