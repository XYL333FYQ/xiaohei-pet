/**
 * 有状态的假后端：照 src-tauri/src/office.rs 的行为和错误文字来回话
 * （OfficeView、record_event、各命令的忙闲判断、revision 只涨不减、关掉/崩溃/重连）。
 * 审批卡和出错原文用的是真的整理文件组件跑出来的样子。
 */
import type { OfficeView, ProviderView } from '../src/ui/OfficeWindow';

type Json = Record<string, any>;
type Listener = (e: { payload: unknown }) => void;

interface Runtime {
  view: OfficeView;
  run: string | null;
  /** 启动时拿定的 API Key，之后改设置也不会变 */
  key: string;
  model: string;
  sessions: Map<string, { title: string; messages: any[] }>;
}

export class FakeOffice {
  revision = 0;
  active: Runtime | null = null;
  lastWorkspace: string | null = null;
  provider: ProviderView = { shared: true, baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-flash', hasKey: true };
  key = 'good';
  pickResult: string | null = 'D:/下载';
  connectError: string | null = null;
  /** 下一次发送时的做法：接受以后由测试用 event() 继续往下演 */
  sendError: string | null = null;
  calls: Array<{ cmd: string; args: Json }> = [];
  /** 某条命令的回话先压着，由测试放行：用来演“推送比回话先到” */
  holds = new Map<string, Promise<void>>();
  /** 推送先攒着不发，用来演乱序 */
  queue: OfficeView[] | null = null;
  granted: Array<{ id: string; action: string }> = [];
  answered: Array<{ id: string; responses: unknown }> = [];
  private disk = new Map<string, Map<string, { title: string; messages: any[] }>>();
  private ambient = new Map<string, boolean>();
  /** 每个文件夹上次选的档位，重连、重启后照旧 */
  trusts = new Map<string, OfficeView['trust']>();
  private listeners = new Map<string, Set<Listener>>();
  private seq = 0;

  listen = async (event: string, fn: Listener) => {
    const set = this.listeners.get(event) ?? new Set();
    this.listeners.set(event, set.add(fn));
    return () => set.delete(fn);
  };
  fire(event: string, payload: unknown): void {
    this.listeners.get(event)?.forEach((fn) => fn({ payload }));
  }
  count(cmd: string): number {
    return this.calls.filter((c) => c.cmd === cmd).length;
  }
  snapshot(): OfficeView {
    return structuredClone(this.active!.view);
  }
  broadcast(): void {
    this.active!.view.revision = ++this.revision;
    const shot = this.snapshot();
    if (this.queue) this.queue.push(shot);
    else this.fire('office-update', shot);
  }
  working(): boolean {
    const v = this.active?.view;
    return Boolean(v && (v.busy || v.permissions.length || v.questions.length));
  }

  invoke = async (cmd: string, args: Json = {}): Promise<unknown> => {
    this.calls.push({ cmd, args });
    await Promise.resolve();
    let result: unknown;
    let error: unknown;
    try {
      result = this.run(cmd, args);
    } catch (e) {
      error = e;
    }
    await this.holds.get(cmd);
    if (error !== undefined) throw error;
    return structuredClone(result);
  };

  private need(): Runtime {
    if (!this.active) throw '请先选一个文件夹';
    return this.active;
  }

  private run(cmd: string, args: Json): unknown {
    switch (cmd) {
      case 'office_get_provider':
        return this.provider;
      case 'office_check_binary_status':
        return { ready: true, version: '0.102.0', pathHint: '', guide: '' };
      case 'office_status':
        return this.active
          ? this.active.view
          : { ...blankView(), path: this.lastWorkspace, revision: ++this.revision };
      case 'office_pick_folder':
        return this.pickResult;
      case 'office_connect':
        return this.connect(args.path);
      case 'office_save_provider':
        if (this.working()) throw '等这个任务做完，再换模型';
        this.provider = { ...this.provider, shared: args.shared, baseUrl: args.baseUrl, model: args.model };
        this.active = null;
        return this.provider;
      case 'office_create_session': {
        const rt = this.need();
        if (this.working()) throw '请先处理完当前任务，或者点「停止任务」';
        this.show(rt, this.newSession(rt));
        return rt.view;
      }
      case 'office_view_session': {
        const rt = this.need();
        if (this.working()) throw '请先处理完当前任务，或者点「停止任务」';
        if (!rt.sessions.has(args.id)) throw '找不到这段对话';
        this.show(rt, args.id);
        return rt.view;
      }
      case 'office_set_trust': {
        const rt = this.need();
        if (this.working() && (args.trust === 'plan') !== (rt.view.trust === 'plan')) throw '等这个任务做完，再换成别的';
        rt.view.trust = args.trust;
        this.trusts.set(rt.view.path!, args.trust);
        if (args.trust === 'full') {
          this.granted.push(...rt.view.permissions.map((p) => ({ id: p.id, action: 'allow' })));
          rt.view.permissions = [];
        }
        this.broadcast();
        return rt.view;
      }
      case 'office_set_ambient': {
        const rt = this.need();
        this.ambient.set(rt.view.path!, args.allowed);
        rt.view.ambientAllowed = args.allowed;
        return rt.view;
      }
      case 'office_send':
        return this.send(args.text);
      case 'office_approve': {
        const rt = this.need();
        if (!rt.view.permissions.some((p) => p.id === args.id)) throw '这一步已经确认过了';
        this.granted.push({ id: args.id, action: args.action });
        rt.view.permissions = rt.view.permissions.filter((p) => p.id !== args.id);
        this.broadcast();
        return null;
      }
      case 'office_answer': {
        const rt = this.need();
        if (!rt.view.questions.some((q) => q.id === args.id)) throw '这个问题已经回答过了';
        this.answered.push({ id: args.id, responses: args.responses });
        rt.view.questions = rt.view.questions.filter((q) => q.id !== args.id);
        this.broadcast();
        return null;
      }
      case 'office_cancel':
        this.need();
        return null;
      default:
        return null;
    }
  }

  private connect(path: string): OfficeView {
    if (this.active?.view.path === path && this.active.view.connected) return this.active.view;
    if (this.working()) throw '请等当前任务做完，或者先点「停止任务」';
    if (!this.provider.hasKey) throw '还没填 API Key，请先在「设置 → 模型」填好';
    this.active = null;
    if (this.connectError) throw this.connectError;
    const sessions = this.disk.get(path) ?? new Map();
    this.disk.set(path, sessions);
    const rt: Runtime = {
      key: this.key,
      model: this.provider.model,
      run: null,
      sessions,
      view: { ...blankView(), path, trust: this.trusts.get(path) ?? 'ask', ambientAllowed: this.ambient.get(path) ?? false, revision: ++this.revision },
    };
    this.show(rt, [...sessions.keys()].pop() ?? this.newSession(rt));
    rt.view.connected = true;
    this.active = rt;
    this.lastWorkspace = path;
    return rt.view;
  }

  private newSession(rt: Runtime): string {
    const id = `s${++this.seq}`;
    rt.sessions.set(id, { title: '新任务', messages: [] });
    return id;
  }

  private show(rt: Runtime, id: string): void {
    rt.view.sessions = [...rt.sessions].map(([sid, s]) => ({ id: sid, title: s.title })).reverse();
    rt.view.session = id;
    rt.view.messages = [...rt.sessions.get(id)!.messages];
    rt.view.permissions = [];
    rt.view.questions = [];
    rt.view.problem = null;
  }

  private send(text: string): null {
    const rt = this.need();
    if (!rt.view.connected || this.working()) throw '整理文件那边正忙，或者正在重新连接，请稍等';
    rt.run = `run${++this.seq}`;
    rt.view.busy = true;
    rt.view.problem = null;
    this.broadcast();
    if (this.sendError) {
      rt.run = null;
      rt.view.busy = false;
      rt.view.problem = this.sendError;
      this.broadcast();
      throw this.sendError;
    }
    this.message('user', text);
    if (rt.key === 'bad') this.finish('unauthorized: Authentication Fails, Your api key: ****-key is invalid');
    return null;
  }

  message(role: 'user' | 'assistant' | 'tool', text: string, tools: string[] = [], id = `m${++this.seq}`): void {
    const rt = this.active!;
    const msg = { id, role, text, tools };
    const at = rt.view.messages.findIndex((m) => m.id === id);
    if (at >= 0) rt.view.messages[at] = msg;
    else rt.view.messages.push(msg);
    rt.sessions.get(rt.view.session!)!.messages = [...rt.view.messages];
    this.broadcast();
  }
  ask(...cards: Json[]): void {
    const { view } = this.active!;
    if (view.trust === 'full') this.granted.push(...cards.map((c) => ({ id: c.id, action: 'allow' })));
    else view.permissions.push(...(cards as any[]));
    this.broadcast();
  }
  question(q: Json): void {
    this.active!.view.questions.push(q as any);
    this.broadcast();
  }
  finish(problem: string | null = null): void {
    const rt = this.active!;
    rt.run = null;
    Object.assign(rt.view, { busy: false, permissions: [], questions: [], problem });
    this.broadcast();
  }
  /** 连接断了：watch_events 先标成断开，busy 还留着 */
  dropConnection(): void {
    Object.assign(this.active!.view, { connected: false, problem: '整理文件那边连接断了，请重新发一次' });
    this.broadcast();
  }
  restore(busy: boolean): void {
    const rt = this.active!;
    this.show(rt, rt.view.session!);
    Object.assign(rt.view, { connected: true, busy });
    this.broadcast();
  }
  crash(tail: string): void {
    Object.assign(this.active!.view, {
      connected: false,
      busy: false,
      permissions: [],
      questions: [],
      problem: `整理文件功能意外停了，点「重新连接」可以接着之前的对话。最后的日志：${tail}`,
    });
    this.broadcast();
  }
}

function blankView(): OfficeView {
  return {
    path: null, connected: false, sessions: [], session: null, messages: [], permissions: [], questions: [],
    trust: 'ask', ambientAllowed: false, busy: false, problem: null, revision: 0, workspaceConfigWarning: false,
  };
}

/** 真的整理文件组件发来的审批卡长这样 */
export const writeCard = (id: string, file: string, content: string, before?: string) => ({
  id, tool_name: before === undefined ? 'write' : 'edit', action: 'write', tool_call_id: `call_${id}`,
  description: `${before === undefined ? 'Create' : 'Edit'} file ${file}`, path: 'D:\\下载',
  params: { file_path: file, new_content: content, ...(before === undefined ? {} : { old_content: before }) },
});
export const bashCard = (id: string, command: string, description = '删除文件') => ({
  id, tool_name: 'bash', action: 'execute', tool_call_id: `call_${id}`, description: `Execute command: ${command}`,
  path: 'D:\\下载', params: { command, description, run_in_background: false, working_dir: '' },
});
