/** 第一次见面的欢迎语。聊天快捷键按此刻真正注册上的那个写，没注册上就只说双击。 */
export function welcomeMessage(shortcuts: Record<string, string | null | undefined>): string {
  const chatKey = typeof shortcuts.chat === 'string' ? shortcuts.chat.trim() : '';
  const how = chatKey ? `双击我或按 ${chatKey} ` : "双击我";
  return `你好呀，我是小黑！${how}就能聊天，右键还有更多功能。`;
}
