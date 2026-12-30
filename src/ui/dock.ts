import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { t } from '../i18n.js';
import { matchesKey, isKeyRelease, decodePrintableKey } from './keys.js';
import { visibleWidth, truncateToWidth, wrapTextWithAnsi } from './tui-shim.js';

const KEY = 'pi-forge-active-panel';
type Kind = 'select' | 'confirm' | 'input' | 'editor' | 'custom';
type Page = { render(width: number): string[]; handleInput?(data: string): void; invalidate?(): void; dispose?(): void };
const rule = (label: string, width: number) => {
  const start = `── ${label} `;
  return truncateToWidth(start + '─'.repeat(Math.max(0, width - visibleWidth(start))), width);
};

function dialog(kind: Kind, [title, value, options]: any[], rows: () => number, done: (result?: unknown) => void): Page {
  const editing = kind === 'editor' || kind === 'input';
  const choices: string[] = kind === 'select' ? value : kind === 'confirm' ? [t('No', '否'), t('Yes', '是')] : [];
  let text = kind === 'editor' ? value ?? '' : '';
  let cursor = Array.from(text).length;
  let index = kind === 'select' ? Math.max(0,choices.indexOf(options?.initialChoice)) : 0, offset = 0, page = 1, max = 0, reveal = true;
  return {
    render(width) {
      const wrap = (s: string) => s.split('\n').flatMap(line => wrapTextWithAnsi(line, width));
      const [first, ...rest] = String(title).split('\n');
      const body = wrap(first).slice(1).concat(rest.flatMap(wrap));
      if (kind === 'confirm' && value) body.push(...wrap(value));
      let focus = -1;
      if (editing) {
        if (kind === 'input' && value) body.push(...wrap(value));
        const chars = Array.from(text);
        const before = chars.slice(0, cursor).join('');
        focus = body.length + wrap(before + '│').length - 1;
        body.push(...wrap(before + '│' + chars.slice(cursor).join('')));
      } else if (kind === 'select') {
        choices.forEach((label, i) => {
          if (i === index) focus = body.length;
          body.push(...wrap((i === index ? '❯ ' : '  ') + label));
        });
      }
      const actions = kind === 'confirm' ? choices.map((label,i) => `${index === i ? '❯' : ' '}${label}`).join('  ') + '  ' : '';
      const footer = actions + (editing ? t('Enter save · Esc cancel', 'Enter 保存 · Esc 取消') : t('Enter select · Esc back', 'Enter 选择 · Esc 返回'));
      page = Math.max(1, rows() - 3);
      max = Math.max(0, body.length - page);
      if ((reveal || kind === 'select') && focus >= 0) offset = Math.min(focus, Math.max(offset, focus - page + 1));
      reveal = false;
      offset = Math.min(max, Math.max(0, offset));
      return [rule(wrap(first)[0] ?? '', width), ...body.slice(offset, offset + page), rule(max ? `${offset + 1}–${Math.min(offset + page, body.length)}/${body.length}` : t('Actions', '操作'), width), footer];
    },
    handleInput(data) {
      const key = (name: string) => matchesKey(data, name);
      if (key('escape')) return done();
      if (key('enter')) return done(editing ? text : kind === 'confirm' ? index === 1 : choices[index]);
      if (key('pageUp') || key('pageDown')) {
        const delta = key('pageUp') ? -page : page;
        if (kind === 'select') index = Math.max(0,Math.min(choices.length - 1,index + delta));
        else offset += delta;
        return;
      }
      if (!editing) {
        if (key('up') || key('left') || key('shift+tab')) index = Math.max(0,index-1);
        else if (key('down') || key('right') || key('tab')) index = Math.min(choices.length-1,index+1);
        else return;
        reveal = true;
        return;
      }
      const chars = Array.from(text as string);
      if (key('left')) cursor = Math.max(0, cursor - 1);
      else if (key('right')) cursor = Math.min(chars.length, cursor + 1);
      else if (key('home')) cursor = 0;
      else if (key('end')) cursor = chars.length;
      else if (key('backspace')) { if (cursor) chars.splice(--cursor,1); }
      else if (key('delete')) chars.splice(cursor,1);
      else {
        const paste = /^\x1b\[200~([\s\S]*)\x1b\[201~$/.exec(data);
        const insert = (paste?.[1] ?? (key('shift+enter') ? '\n' : decodePrintableKey(data) ?? (/^[^\x00-\x1f\x7f]+$/u.test(data) ? data : ''))).replace(/\r\n?/g,'\n').replace(/[\x00-\x09\x0b-\x1f\x7f]/g,'');
        text = chars.slice(0,cursor).join('') + insert + chars.slice(cursor).join('');
        cursor += Array.from(insert).length;
        reveal = true;
        return;
      }
      text = chars.join(''); reveal = true;
    },
  };
}

/** One instance per extension factory. Never patch Pi's shared UI/context. */
export class ForgeDock {
  private active?: { mount(): void; cancel(): void };
  private generation = 0;
  private pending = new Set<{ begin(): void; cancel(): void }>();
  private advance() {
    if (!this.stopped && !this.active) this.pending.values().next().value?.begin();
  }
  private stopped = false;
  private branch = 0;
  private contexts = new WeakMap<object, any>();
  private hosts = new WeakMap<object, any>();
  changeBranch() { this.branch++; this.contexts = new WeakMap(); this.hosts = new WeakMap(); for (const request of this.pending) request.cancel(); this.active?.cancel(); }
  // Pi measures the above-editor widgets in insertion order, then clips the
  // bottom of their shared container. Count each preceding Forge widget's
  // actual rows in that same render pass, without rendering it twice.
  private readonly widgetRows = new Map<string, number>();
  shutdown() { this.stopped = true; this.generation++; this.changeBranch(); this.widgetRows.clear(); }
  start() { this.stopped = false; }

  context<C extends { mode?: string; hasUI?: boolean; ui?: any }>(ctx: C): C {
    if (!ctx || ctx.mode !== 'tui' || !ctx.hasUI || !ctx.ui) return ctx;
    const host = ctx.ui;
    if (!host.setWidget || !host.onTerminalInput) return ctx;
    const cached = this.contexts.get(ctx);
    if (cached?.host === host) return cached.context;
    const generation = this.generation, branch = this.branch;
    const current = () => !this.stopped && generation === this.generation;
    const ui = this.hosts.get(host) ?? new Proxy(host, { get: (target, prop) => {
      if (prop === 'setWidget') return (...args: any[]) => {
        if (!current()) return;
        const [key, content, options] = args;
        this.widgetRows.delete(key);
        if (content !== undefined && options?.placement !== 'belowEditor') {
          if (Array.isArray(content)) this.widgetRows.set(key, content.length);
          else if (typeof content === 'function') {
            args[1] = (...factoryArgs: any[]) => {
              const component = content(...factoryArgs);
              return new Proxy(component, { get: (widget, property) => {
                if (property === 'render') return (...renderArgs: any[]) => {
                  const lines = widget.render(...renderArgs);
                  this.widgetRows.set(key, lines.length);
                  return lines;
                };
                const value = Reflect.get(widget, property);
                return typeof value === 'function' ? value.bind(widget) : value;
              }});
            };
            this.widgetRows.set(key, 0);
          }
        }
        target.setWidget(...args);
        if (content !== undefined && options?.placement !== 'belowEditor') this.active?.mount();
      };
      if (['select','confirm','input','editor','custom'].includes(String(prop))) return (...args: any[]) => {
        const kind = prop as Kind;
        if (!current() || branch !== this.branch) return Promise.resolve(kind === 'confirm' ? false : undefined);
        return this.open(target,kind,args);
      };
      return Reflect.get(target,prop);
    }});
    this.hosts.set(host, ui);
    const context = new Proxy(ctx, { get: (target,prop) => prop === 'ui' ? ui : Reflect.get(target,prop) });
    this.contexts.set(ctx, { host, context });
    return context;
  }

  private open(host: any, kind: Kind, args: any[]): Promise<unknown> {
    const opts = args[2] ?? {};
    const cancelValue = kind === 'confirm' ? false : undefined;
    if (opts.signal?.aborted) return Promise.resolve(cancelValue);
    const deadline = typeof opts.timeout === 'number' ? Date.now() + opts.timeout : Infinity;
    return new Promise((resolve,reject) => {
      let page: Page | undefined, tui: any, editor: any, off: (() => void) | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let height = 1, tiny = true, closed = false, view = 0, clientLayout = false;
      // Alt-screen handles paging before terminal listeners. Keep one focus
      // target across widget refreshes; never patch the actual editor.
      const restoreEditor = () => {
        if (closed && tui?.getFocusedComponent?.() === panelFocus) tui.setFocus(editor);
      };
      const panelFocus = {
        render: () => [], invalidate() {},
        get capturesViewportInput(): boolean { return ownsFocus(); },
        get focused(): boolean { return tui.getFocusedComponent() === panelFocus; },
        set focused(value: boolean) {
          // An overlay may restore its saved target after our request ended.
          if (value && closed) queueMicrotask(restoreEditor);
        },
      };
      const ownsFocus = (): boolean => !closed && !!editor && !tui.hasOverlay?.()
        && tui.getFocusedComponent() === (typeof tui.setFocus === 'function' ? panelFocus : editor);
      const finish = (value?: unknown, error?: unknown) => {
        if (closed) return;
        closed = true; ++view;
        this.pending.delete(request);
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', cancel);
        try { off?.(); } catch { /* detached */ }
        try { restoreEditor(); } catch { /* detached */ }
        try { page?.dispose?.(); } catch { /* detached */ }
        if (this.active === session) {
          this.active = undefined;
          try { host.setWidget(KEY,undefined); } catch { /* detached */ }
        }
        if (error) reject(error); else resolve(value ?? cancelValue);
        queueMicrotask(() => this.advance());
      };
      const cancel = () => finish();
      const fail = (error: unknown) => finish(undefined,error);
      const mount = () => {
        if (closed || clientLayout) return;
        const token = ++view;
        try {
          host.setWidget(KEY,(screen: any,theme: any) => {
            tui = screen;
            if (!page) {
              // Pi Web exposes a virtual rendering surface, not terminal focus.
              // Delegate once to its own dialog bridge instead of capturing keys.
              if (typeof screen.getFocusedComponent !== 'function') {
                clientLayout = true;
                return { render: () => [], invalidate() {} };
              }
              editor = screen.getFocusedComponent();
              const nativeEditor = editor?.constructor?.name === 'CustomEditor' && editor.getCursor;
              const customEditor = host.getEditorComponent?.() && typeof editor?.getText === 'function'
                && typeof editor.setText === 'function' && typeof editor.onSubmit === 'function'
                && (editor.getExpandedText?.() ?? editor.getText()) === host.getEditorText?.();
              if ((!nativeEditor && !customEditor) || screen.hasOverlay?.() || screen.getFocusedComponent() !== editor) {
                host.notify?.(t('Chat editor unavailable; panel cancelled.', '聊天编辑器不可用，已取消面板。'),'warning');
                queueMicrotask(cancel);
                return { render: () => [], invalidate() {} };
              }
              screen.setFocus?.(panelFocus);
              const terminal = new Proxy(screen.terminal,{get: (target,p) => p === 'rows' ? height : Reflect.get(target,p)});
              const viewport = new Proxy(screen,{get: (target,p) => {
                if (p === 'terminal') return terminal;
                if (p === 'forgeDock') return true;
                const value = Reflect.get(target,p); return typeof value === 'function' ? value.bind(target) : value;
              }});
              page = kind === 'custom' ? args[0](viewport,theme,undefined,(v: unknown) => queueMicrotask(() => finish(v))) : dialog(kind,args,() => height,finish);
            }
            return {
              invalidate: () => page?.invalidate?.(),
              dispose: () => { if (token === view) queueMicrotask(() => { if (token === view) cancel(); }); },
              render: (width: number) => {
                if (closed || token !== view || !ownsFocus()) return [];
                try {
                  const draft = String(host.getEditorText?.() ?? '').split('\n').reduce((n,line) => n + Math.max(1,Math.ceil(visibleWidth(line)/Math.max(1,width-4))),0);
                  height = screen.terminal.rows - 7 - Math.min(Math.max(5,Math.floor(screen.terminal.rows * 0.3)),Math.max(draft,editor.renderedVisibleLineCount ?? 1)) - (editor.renderedAutocompleteHeight ?? 0) - [...this.widgetRows.values()].reduce((sum, rows) => sum + rows, 0);
                  tiny = width < 34 || height < (kind === 'custom' ? 8 : 5);
                  if (tiny) return [truncateToWidth(t('Esc · enlarge window','Esc · 请放大窗口'),width)];
                  const lines = page!.render(width).slice();
                  // Legacy full-height components reserve empty rows for non-dock hosts.
                  while (lines.length && !lines.at(-1)!.trim()) lines.pop();
                  return (lines.length > height ? [lines[0], ...lines.slice(1,height-1),lines.at(-1)!] : lines).map(line => truncateToWidth(line,width));
                } catch (err) { queueMicrotask(() => fail(err)); return []; }
              },
            };
          },{placement:'aboveEditor'});
        } catch (err) { fail(err); }
      };
      const session = { mount,cancel };
      const request = { cancel, begin: () => {
        this.pending.delete(request);
        if (closed || this.stopped || opts.signal?.aborted || Date.now() >= deadline) return cancel();
        this.active = session;
        mount();
        if (clientLayout && !closed) {
          try {
            ++view;
            host.setWidget(KEY,undefined);
            const params = args.slice();
            // Virtual hosts choose their own focus. Preserve the original option
            // order and values, and identify the return point in the title.
            if (kind === 'select' && opts.initialChoice && args[1].includes(opts.initialChoice)) {
              params[0] += `\n${t('Returning from', '上次选择')}: ${opts.initialChoice}`;
            }
            if (kind !== 'custom' && kind !== 'editor' && Number.isFinite(deadline))
              params[2] = {...opts, timeout: Math.max(0,deadline-Date.now())};
            Promise.resolve(host[kind](...params)).then(value => {
              if (opts.signal?.aborted || Date.now() >= deadline) cancel();
              else finish(kind === 'confirm' ? value === true : value);
            },fail);
          } catch (error) { fail(error); }
          return;
        }
        if (closed || !page) { cancel(); return; }
        try {
          off = host.onTerminalInput((data: string) => {
            if (closed || !ownsFocus()) return;
            if (Date.now() >= deadline || opts.signal?.aborted) { cancel(); return {consume:true}; }
            if (matchesKey(data,'ctrl+c')) { cancel(); return {consume:true}; }
            try {
              if (!isKeyRelease(data)) {
                if (!tiny) page?.handleInput?.(data);
                else if (matchesKey(data,'escape')) cancel();
                tui.requestRender();
              }
            } catch (err) { fail(err); }
            return { consume:true };
          });
        } catch (err) { fail(err); }
      }};
      opts.signal?.addEventListener('abort',cancel,{once:true});
      if (Number.isFinite(deadline)) timer = setTimeout(cancel,Math.max(0,deadline-Date.now()));
      this.pending.add(request);
      if (this.active) host.notify?.(t('Forge request waiting for the active panel.', 'Forge 请求正在等待当前面板关闭。'),'info');
      this.advance();
    });
  }
}

/** Adapt only callbacks registered by this extension, not third-party commands. */
export function dockApi(pi: ExtensionAPI, dock: ForgeDock, beforeAgentRegistration?: (tool: any) => void): ExtensionAPI {
  const rpcViews = new WeakMap<object, any>();
  const wrap = (fn: Function) => function(this: unknown,...args: any[]) {
    const i = args.length - 1;
    if (i >= 0) {
      const ctx = args[i];
      // Pi RPC forwards arbitrary JSON values. Only literal true is consent.
      if (ctx?.mode === 'rpc' && ctx.hasUI && typeof ctx.ui?.confirm === 'function') {
        const host = ctx.ui;
        const ui = rpcViews.get(host) ?? new Proxy(host, { get(target, prop) {
          if (prop === 'confirm') return async (...params: any[]) => (await target.confirm(...params)) === true;
          return Reflect.get(target, prop);
        }});
        rpcViews.set(host,ui);
        args[i] = new Proxy(ctx, {get: (target, prop) => prop === 'ui' ? ui : Reflect.get(target, prop)});
      } else args[i] = dock.context(ctx);
    }
    return fn.apply(this,args);
  };
  return new Proxy(pi,{get(target,prop) {
    const original = Reflect.get(target,prop);
    if (typeof original !== 'function') return original;
    if (prop === 'on') return (name: string,fn: Function) => original.call(target,name,name === 'ui_prompt_end' || name === 'ui_prompt_start' ? fn : wrap(fn));
    if (prop === 'registerTool') return (tool: any) => {
      if (tool.name === 'Agent' && beforeAgentRegistration) {
        // The catalog and schedule registries key metadata by the actual tool object.
        if (typeof tool.execute === 'function') tool.execute = wrap(tool.execute);
        beforeAgentRegistration(tool);
        return original.call(target,tool);
      }
      return original.call(target,{...tool,execute:wrap(tool.execute)});
    };
    if (prop === 'registerCommand' || prop === 'registerShortcut') return (name: string,spec: any) => original.call(target,name,{...spec,handler:wrap(spec.handler)});
    return original;
  }});
}
