import { describe, expect, it, vi } from 'vitest';
import { ForgeDock, dockApi } from '../src/ui/dock.js';
class CustomEditor { getCursor(){return {line:0,col:0};} renderedVisibleLineCount=1; renderedAutocompleteHeight=0; }
function fixture(mode='tui') {
 const editor=new CustomEditor(); let focus:any=editor; let handler:((s:string)=>any)|undefined;
 const widgets=new Map<string,any>();
 const tui={ terminal:{ rows:24,columns:80 },getFocusedComponent:()=>focus,setFocus(next:any){
   if ('focused' in focus) focus.focused=false;
   focus=next;
   if ('focused' in focus) focus.focused=true;
 },hasOverlay:()=>false,requestRender:vi.fn() };
 const host={getEditorText:()=> 'draft', notify:vi.fn(),setWidget(key:string,content:any) { widgets.get(key)?.dispose?.(); widgets.delete(key); if(content) widgets.set(key,typeof content==='function'?content(tui,{}):content); },onTerminalInput(fn:any){handler=fn; return ()=>{handler=undefined;};},select:vi.fn(),confirm:vi.fn()};
 const ctx={mode,hasUI:true,ui:host}; const dock=new ForgeDock();
 return {dock,ctx,host,widgets,tui,send:(s:string)=>/^\[[56]~$/.test(s) && !focus.capturesViewportInput ? 'viewport' : handler?.(s),focus:tui.setFocus,render:()=>widgets.get('pi-forge-active-panel')?.render(80)};
}
describe('Forge dock',()=>{
 it('reuses callback contexts and host views only within a branch and lifecycle',async()=>{
  const f=fixture(), callbacks:Function[]=[];
  const pi={on:(_name:string,fn:Function)=>callbacks.push(fn)};
  const api=dockApi(pi as any,f.dock);
  api.on('session_start',((_e:any,ctx:any)=>ctx) as any);
  api.on('session_start',((_e:any,ctx:any)=>ctx) as any);
  const first=callbacks[0]({},f.ctx), second=callbacks[1]({},f.ctx);
  const tool=callbacks[0]({}, {...f.ctx, toolMarker:true});
  expect(first).toBe(second); expect(tool).not.toBe(first); expect(tool.ui).toBe(first.ui);
  f.dock.changeBranch(); expect(await first.ui.confirm('old','branch')).toBe(false);
  const next=callbacks[0]({},f.ctx); expect(next.ui).not.toBe(first.ui);
  f.dock.shutdown(); f.dock.start(); expect(await next.ui.confirm('old','lifecycle')).toBe(false);
  expect(callbacks[0]({},f.ctx).ui).not.toBe(next.ui);
 });
 it('routes paging only while focused, including remount and overlay restoration',async()=>{
  const f=fixture(), ui=f.dock.context(f.ctx).ui;
  const editor=f.tui.getFocusedComponent(), abort=new AbortController();
  expect(f.send('\x1b[6~')).toBe('viewport');
  ui.setWidget('monitor',['initial']);
  const result=ui.select('Page',Array.from({length:50},(_,i)=>String(i)),{signal:abort.signal});
  const target=f.tui.getFocusedComponent();expect(target).not.toBe(editor);f.render();
  expect(f.send('\x1b[6~')).toEqual({consume:true});
  const overlay={};f.focus(overlay);f.tui.hasOverlay=()=>true;
  ui.setWidget('monitor',['updated']);await Promise.resolve();
  expect(f.tui.getFocusedComponent()).toBe(overlay);expect(target.capturesViewportInput).toBe(false);
  expect(f.send('\x1b[5~')).toBe('viewport');expect(f.render()).toEqual([]);
  f.tui.hasOverlay=()=>false;f.focus(target);f.render();expect(f.send('\x1b[5~')).toEqual({consume:true});
  expect(f.render()).toContain('❯ 0');
  f.focus(overlay);abort.abort();expect(await result).toBeUndefined();expect(f.tui.getFocusedComponent()).toBe(overlay);
  f.focus(target);expect(target.capturesViewportInput).toBe(false);await Promise.resolve();
  expect(f.tui.getFocusedComponent()).toBe(editor);expect(f.send('\x1b[6~')).toBe('viewport');
 });
 it('restores the same custom editor and cursor on close, exception and shutdown',async()=>{
  const f=fixture(),ui=f.dock.context(f.ctx).ui;
  const editor={focused:true,getText:()=> 'draft',setText:vi.fn(),onSubmit:vi.fn(),cursor:3};
  Object.assign(f.host,{getEditorComponent:()=>()=>editor});f.focus(editor);
  const result=ui.select('Pick',['first']);f.render();f.send('\r');expect(await result).toBe('first');
  expect(f.tui.getFocusedComponent()).toBe(editor);
  const failed=ui.custom(()=>({render(){throw Error('render failure');}}));f.render();
  await expect(failed).rejects.toThrow('render failure');expect(f.tui.getFocusedComponent()).toBe(editor);
  const pending=ui.confirm('Test','detail');f.dock.shutdown();expect(await pending).toBe(false);
  expect(f.tui.getFocusedComponent()).toBe(editor);expect(editor.focused).toBe(true);
  expect(editor.setText).not.toHaveBeenCalled();expect(editor.onSubmit).not.toHaveBeenCalled();expect(editor.cursor).toBe(3);
 });
 it('reserves actual preceding widget rows and restores space after removal',async()=>{
  const f=fixture(); const ui=f.dock.context(f.ctx).ui;
  ui.setWidget('todo',()=>({render:()=>['one','two','three']})); ui.setWidget('goal',['one','two']);
  const result=ui.custom((tui:any,_theme:any,_keys:any,done:any)=>({render:()=>Array.from({length:tui.terminal.rows},(_,i)=>i===tui.terminal.rows-1?'actions':`row ${i}`),handleInput:(s:string)=>{if(s==='\x1b')done(false);}}));
  f.widgets.get('todo').render(80);
  expect(f.render()).toHaveLength(11); expect(f.render().at(-1)).toBe('actions');
  ui.setWidget('todo',undefined);ui.setWidget('goal',undefined);
  expect(f.render()).toHaveLength(16);f.send('\x1b');expect(await result).toBe(false);
 });
 it('keeps custom content interactive with seven usable rows',async()=>{
  const f=fixture();f.tui.terminal.rows=16;const ui=f.dock.context(f.ctx).ui;
  ui.setWidget('monitor',['one']);let keys=0;
  const result=ui.custom((tui:any,_theme:any,_keys:any,done:any)=>({render:()=>[`height ${tui.terminal.rows}`,'content','Esc'],handleInput:(s:string)=>{keys++;if(s==='\x1b')done('closed');}}));
  expect(f.render()).toContain('height 7');f.send('\x1b[B');expect(keys).toBe(1);f.send('\x1b');expect(await result).toBe('closed');
 });
 it('selects original values and restores input; remounts after a widget refresh',async()=>{
  const f=fixture(); const ui=f.dock.context(f.ctx).ui;
  ui.setWidget('monitor',['old']); const result=ui.select('Test',['one','two']);
  expect(f.render()).toContain('❯ one'); ui.setWidget('monitor',['new']);
  expect([...f.widgets.keys()]).toEqual(['monitor','pi-forge-active-panel']);
  await Promise.resolve(); expect(f.send('\x1b[B')).toEqual({consume:true}); expect(f.render()).toContain('❯ two');
  expect(f.send('\r')).toEqual({consume:true}); expect(await result).toBe('two'); expect(f.send('x')).toBeUndefined();
 });
 it('yields foreign focus and never confirms after abort',async()=>{
  const f=fixture();const ui=f.dock.context(f.ctx).ui; const abort=new AbortController();const result=ui.confirm('Title','Text',{signal:abort.signal});
  f.focus({});expect(f.send('\r')).toBeUndefined();abort.abort();expect(await result).toBe(false);expect(f.widgets.size).toBe(0);
 });
 it('cancels on shutdown and rejects late result',async()=>{
  const f=fixture();const ui=f.dock.context(f.ctx).ui;let done:(x:any)=>void=()=>{};
  const result=ui.custom((_t:any,_th:any,_k:any,cb:any)=>{done=cb;return {render:()=>['body'],handleInput(){}};});
  f.dock.shutdown(); done('late');expect(await result).toBeUndefined();expect(f.send('x')).toBeUndefined();
 });
 it('does not adapt RPC or headless contexts',()=>{
  const f=fixture('rpc');expect(f.dock.context(f.ctx)).toBe(f.ctx);
  const noUi={...f.ctx,mode:'tui',hasUI:false};expect(f.dock.context(noUi)).toBe(noUi);
 });
 it('allows only escape in an unsafe small viewport',async()=>{
  const f=fixture();f.tui.terminal.rows=5;const ui=f.dock.context(f.ctx).ui;const result=ui.confirm('Title','Text');expect(f.render()?.[0]).toContain('Esc');f.send('\r');expect(f.widgets.size).toBe(1);f.send('\x1b');expect(await result).toBe(false);
 });
 it('counts queue time toward the original deadline and cancels stale generations',async()=>{
  vi.useFakeTimers();
  try {
   const f=fixture();const ui=f.dock.context(f.ctx).ui;
   const parent=ui.select('parent',['first']);f.render();
   const expired=ui.confirm('approval','detail',{timeout:25});
   await vi.advanceTimersByTimeAsync(26);expect(await expired).toBe(false);
   const queued=ui.confirm('queued','detail');f.dock.shutdown();
   expect(await parent).toBeUndefined();expect(await queued).toBe(false);expect(f.widgets.size).toBe(0);
   f.dock.start();expect(await ui.confirm('late','detail')).toBe(false);
  } finally {vi.useRealTimers();}
 });
 it('resumes a pending request only after release',async()=>{
  const f=fixture();const ui=f.dock.context(f.ctx).ui;
  const parent=ui.select('parent',['first']);const next=ui.confirm('next','detail');
  expect(f.render()[0]).toContain('parent');f.send('');await parent;await Promise.resolve();
  expect(f.render()[0]).toContain('next');f.send('');expect(await next).toBe(false);
 });
 it('captures ordinary text and bracketed paste without changing the chat draft',async()=>{
  const f=fixture(); const ui=f.dock.context(f.ctx).ui;const result=ui.input('Name','placeholder');
  f.render();f.send('a');f.send('中');f.send('\x1b[200~bc\x1b[201~');f.send('\r');
  expect(await result).toBe('a中bc');expect(f.host.getEditorText()).toBe('draft');
 });
 it('consumes Ctrl+C while cancelling without changing draft',async()=>{
  const f=fixture();const result=f.dock.context(f.ctx).ui.confirm('prompt','detail');f.render();
  expect(f.send('\x03')).toEqual({consume:true});expect(await result).toBe(false);expect(f.host.getEditorText()).toBe('draft');
 });
 it('page navigation and resize never submit an invisible selection',async()=>{
  const f=fixture();const choices=Array.from({length:40},(_,i)=>`choice-${i}`);
  const result=f.dock.context(f.ctx).ui.select('title',choices);f.render();f.send('\x1b[6~');
  const lines=f.render();const chosen=lines.find((line:string)=>line.startsWith('❯ '))!.slice(2);
  expect(chosen).not.toBe('choice-0');f.tui.terminal.rows=15;expect(f.render().some((line:string)=>line===`❯ ${chosen}`)).toBe(true);
  f.send('\r');expect(await result).toBe(chosen);
 });
 it('accepts only literal true from RPC confirmation callbacks',async()=>{
  let callback:any; const pi={registerCommand(_name:string,spec:any){callback=spec.handler;}};
  dockApi(pi as any,new ForgeDock()).registerCommand('probe',{handler:async (_args:any,ctx:any)=>ctx.ui.confirm('title','detail')} as any);
  for(const value of ['false',1,{},false,undefined]) expect(await callback('',{mode:'rpc',hasUI:true,ui:{confirm:async()=>value}})).toBe(false);
  expect(await callback('',{mode:'rpc',hasUI:true,ui:{confirm:async()=>true}})).toBe(true);
 });
 it('retains widget update and removal across tree changes without accepting stale interactions',async()=>{
  const f=fixture();const ui=f.dock.context(f.ctx).ui;ui.setWidget('monitor',['old']);
  f.dock.changeBranch();ui.setWidget('monitor',['new']);expect(f.widgets.get('monitor')).toEqual(['new']);
  ui.setWidget('monitor',undefined);expect(f.widgets.has('monitor')).toBe(false);
  expect(await ui.confirm('stale','detail')).toBe(false);
 });
});

it('marks a virtual client return without changing option order or raw answers', async () => {
  const f = fixture();
  Object.assign(f.tui, { getFocusedComponent: undefined });
  const choices = ['Runs', 'Settings'];
  f.host.select.mockResolvedValue('Settings');
  expect(await f.dock.context(f.ctx).ui.select('Forge', choices, { initialChoice: 'Settings' })).toBe('Settings');
  expect(f.host.select).toHaveBeenCalledExactlyOnceWith('Forge\nReturning from: Settings', ['Runs', 'Settings'], { initialChoice: 'Settings' });
  expect(f.widgets.size).toBe(0);
});
