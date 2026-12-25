/** 第一次见面的欢迎语（v2 规格：首启只用轻气泡，不自动弹窗，所以这里告诉用户引导在哪）。聊天快捷键按此刻真正注册上的那个写，没注册上就只说双击。 */
export function welcomeMessage(shortcuts: Record<string, string | null | undefined>): string {
  const chatKey = typeof shortcuts.chat === 'string' ? shortcuts.chat.trim() : '';
  const how = chatKey ? `双击我或按 ${chatKey} ` : "双击我";
  return `你好呀，我是小黑！${how}就能聊天。想看怎么玩，右键我，选「更多 → 入门引导」。`;
}
