/**
 * 整理文件时出的错，有的是小黑自己写的中文，有的是模型那边的英文原文
 * （比如 “unauthorized: Authentication Fails”）。这里统一翻成看得懂、知道下一步怎么办的话，
 * 原文留着，折叠起来给想看的人看。
 */

export type OfficeProblemKind = 'key' | 'model' | 'balance' | 'busy' | 'offline' | 'other';

export interface OfficeProblem {
  text: string;
  /** 折叠起来的原文；已经是大白话时为 null */
  detail: string | null;
  kind: OfficeProblemKind;
}

const RULES: ReadonlyArray<{ kind: OfficeProblemKind; test: RegExp; text: string }> = [
  {
    kind: 'balance',
    test: /payment required|insufficient[_ ]?(balance|quota|credit)|余额不足|欠费|\bbilling\b|\b402\b/i,
    text: '模型账户的余额不够了，充值以后再发一次就行。',
  },
  {
    kind: 'key',
    test: /unauthorized|authentication|invalid[_ ]?(x-)?api[_ ]?key|incorrect api key|\bapi key\b.*(invalid|expired)|\b401\b/i,
    text: 'API Key 不对，或者已经失效了。到「设置 → 模型」换一个能用的，回来再发一次。',
  },
  {
    kind: 'model',
    test: /model[_ ]?not[_ ]?(exist|found)|model .*(does not exist|not found|not supported)|no such model|unknown model/i,
    text: '没有这个模型，可能是模型名称写错了。到「设置 → 模型」检查一下，回来再发一次。',
  },
  {
    kind: 'busy',
    test: /too many requests|rate limit|\b429\b/i,
    text: '发得太快了，模型那边暂时不接。等一两分钟再发一次。',
  },
  {
    kind: 'other',
    test: /context[_ ]?length|maximum context|context window|too many tokens|request (entity )?too large|\b413\b/i,
    text: '这段对话太长，模型装不下了。点「新对话」重新开一段，再把要做的事发一次。',
  },
  {
    kind: 'other',
    test: /content.*(risk|filter|policy)|\bmoderation\b/i,
    text: '模型那边的安全检查没让它通过，换个说法再发一次。',
  },
  {
    kind: 'busy',
    test: /internal server error|bad gateway|service unavailable|gateway timeout|overloaded|server (error|busy)|\b50[0234]\b/i,
    text: '模型那边出了故障，不是你这边的问题。过一会儿再发一次。',
  },
  {
    kind: 'other',
    test: /\b(session|agent)\b.*\bbusy\b/i,
    text: '小黑还在做上一件事，等她做完，或者先点「停止任务」。',
  },
  {
    kind: 'key',
    test: /\bforbidden\b|permission denied by provider|\b403\b/i,
    text: '这个 API Key 用不了这个模型。到「设置 → 模型」检查一下，回来再发一次。',
  },
  {
    kind: 'offline',
    test: /unexpected eof|connection (refused|reset|closed|aborted)|no such host|dial tcp|i\/o timeout|tls handshake|\btimeout\b|timed out|deadline exceeded|network|transport error|proxyconnect/i,
    text: '和模型那边的连接断了，多半是网络不稳。检查一下网络，再发一次。',
  },
];

/** 用户自己点了停止，不算出错。 */
export function isCancelText(raw: string): boolean {
  return /^(retry error: )?(context cancell?ed|request cancell?ed( by user)?)\.?$/i.test(raw.trim());
}

/** shared：用的是聊天那套模型设置；单独设置时，要改的地方在这个窗口左边。 */
export function explainOfficeProblem(raw: string, shared = true): OfficeProblem {
  const msg = raw.trim();
  // 小黑自己写的话后面跟着日志：话留下，日志折叠
  const log = msg.match(/^([\s\S]*?)(?:最后的日志|刚启动就停了)：([\s\S]+)$/);
  if (log) {
    const crashed = msg.includes('最后的日志：');
    return {
      text: crashed ? log[1].trim() : '整理文件功能刚启动就停了。点「重新连接」再试一次；还不行就退出小黑再打开。',
      detail: log[2].trim(),
      kind: 'other',
    };
  }
  // 中文开头的都是小黑自己写的；模型那边的原文总是英文开头
  if (/^[\u3400-\u9fff「“（]/.test(msg)) return { text: msg, detail: null, kind: msg.includes('API Key') ? 'key' : 'other' };
  const hit = RULES.find((rule) => rule.test.test(msg));
  if (!hit) {
    return { text: '小黑这次没做完，出了点意外。可以再发一次；老是这样就换个说法，或者把事情拆小一点。', detail: msg, kind: 'other' };
  }
  const text = shared ? hit.text : hit.text.replace('到「设置 → 模型」', '在左边「整理文件用的模型」里');
  return { text, detail: msg, kind: hit.kind };
}
