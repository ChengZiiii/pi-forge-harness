import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { AgentManager } from '../agent-manager.js';
import { t } from '../i18n.js';
import { SETTINGS_DEFAULTS } from '../settings-defaults.js';
import { resolveConcurrencyPreference, resolveConcurrencyPreferences, saveConcurrencyPreference } from '../settings.js';
import { currentTrust } from '../current-trust.js';
import type { ConcurrencySettingsAdapter, ConcurrencyKind, ConcurrencyValue } from '../ui/settings-schema.js';
import { SessionPreferencesStore } from './session-preferences.js';
import { bindMainInvocation, clearMainInvocation, setSessionPermissionOverride, type PermissionMode } from './permission-mode.js';

let active: Binding | undefined;
export const activePreferences = () => active;
export function startPreferences(ctx: ExtensionContext, manager: AgentManager, ledger: string) {
  active?.close();
  active = new Binding(ctx, manager, ledger);
}
export function stopPreferences(id: string) {
  if (active?.id === id) { active.close(); active = undefined; }
}
class Binding {
  readonly id: string;
  private store: SessionPreferencesStore;
  private token;
  private readonly sessionFile: string | undefined;
  private readonly cwd: string;
  private pendingLimits = new Map<ConcurrencyKind, ConcurrencyValue | undefined>();
  private sessionLimit(kind: ConcurrencyKind) {
    return this.pendingLimits.has(kind) ? this.pendingLimits.get(kind) : this.store.read(this.token)?.concurrency?.[kind];
  }
  private pendingPermission?: { value?: PermissionMode };
  constructor(private ctx: ExtensionContext, private manager: AgentManager, ledger: string) {
    this.id = ctx.sessionManager.getSessionId();
    this.sessionFile = ctx.sessionManager.getSessionFile();
    this.cwd = ctx.cwd;
    this.store = new SessionPreferencesStore(ledger);
    this.token = this.store.bind(ctx);
    bindMainInvocation(this.id, ctx.cwd, ctx.mode);
    setSessionPermissionOverride(this.id, this.store.read(this.token)?.permission);
    manager.setConcurrencyResolver((kind, run) => {
      if (run !== undefined && this.ctx.sessionManager.getSessionId() === this.id && this.ctx.cwd === this.cwd && (!this.sessionFile || this.ctx.sessionManager.getSessionFile() === this.sessionFile)) return { value: run, source: "run" };
      return resolveConcurrencyPreference({ cwd: ctx.cwd, kind, session: this.sessionLimit(kind), projectTrusted: currentTrust(ctx), defaultValue: SETTINGS_DEFAULTS.maxConcurrent });
    });
  }
  permission(id: string, value: PermissionMode | undefined, ui: Pick<ExtensionContext['ui'], 'notify'>) {
    if (id !== this.id) return false;
    let ok = false;
    try { ok = this.store.update(this.token, prefs => { prefs.permission = value; }); } catch {
      ui.notify(t('Could not save session preference; the effective mode was not changed.', '会话偏好保存失败，当前权限模式未变。'), 'error');
      return false;
    }
    if (!ok) {
      this.pendingPermission = { value };
      ui.notify(t('Session preference is temporary; persistence could not be verified.', '会话偏好仅临时生效，尚未确认持久保存。'), 'warning');
    } else this.pendingPermission = undefined;
    return true;
  }
  flush() {
    if (this.pendingLimits.size) {
      try {
        if (this.store.update(this.token, prefs => {
          prefs.concurrency ??= {};
          for (const [kind, value] of this.pendingLimits) {
            if (value === undefined) delete prefs.concurrency[kind]; else prefs.concurrency[kind] = value;
          }
        })) this.pendingLimits.clear();
      } catch { /* A temporary choice remains temporary on failure. */ }
    }
    if (!this.pendingPermission) return;
    const { value } = this.pendingPermission;
    try { if (this.store.update(this.token, prefs => { prefs.permission = value; })) this.pendingPermission = undefined; } catch { /* Keep the unsaved preference temporary. */ }
  }
  readonly adapter: ConcurrencySettingsAdapter = {
    readPage: ctx => {
      if (ctx.sessionManager.getSessionId() !== this.id || ctx.cwd !== this.ctx.cwd) throw Error('Session changed');
      const session = { ...this.store.read(this.token)?.concurrency };
      for (const [kind, value] of this.pendingLimits) {
        if (value === undefined) delete session[kind]; else session[kind] = value;
      }
      const views = resolveConcurrencyPreferences({ cwd: ctx.cwd, session, projectTrusted: currentTrust(ctx), defaultValue: SETTINGS_DEFAULTS.maxConcurrent });
      return Object.fromEntries((['agent', 'crew', 'swarm', 'dynamic'] as const).map(kind => {
        const r = views[kind];
        return [kind, { effective: r.value, source: r.source as 'session' | 'project' | 'global' | 'default', explicit: r.explicit, inherited: {
          session: r.inherited.session!.value, project: r.inherited.project!.value, global: r.inherited.global!.value,
        } }];
      })) as Record<ConcurrencyKind, import('../ui/settings-schema.js').ConcurrencyPreferenceView>;
    },
    read: (ctx, kind) => {
      if (ctx.sessionManager.getSessionId() !== this.id || ctx.cwd !== this.ctx.cwd) throw Error('Session changed');
      const session = this.sessionLimit(kind);
      const r = resolveConcurrencyPreference({ cwd: ctx.cwd, kind, session, projectTrusted: currentTrust(ctx), defaultValue: SETTINGS_DEFAULTS.maxConcurrent });
      return { effective: r.value, source: r.source as 'session' | 'project' | 'global' | 'default', explicit: r.explicit, inherited: {
        session: r.inherited.session!.value, project: r.inherited.project!.value, global: r.inherited.global!.value,
      } };
    },
    write: (ctx, kind: ConcurrencyKind, scope, value: ConcurrencyValue | undefined) => {
      if (ctx.sessionManager.getSessionId() !== this.id || ctx.cwd !== this.ctx.cwd) return false;
      const ok = scope === 'session' ? this.store.update(this.token, prefs => {
        prefs.concurrency ??= {};
        if (value === undefined) delete prefs.concurrency[kind]; else prefs.concurrency[kind] = value;
      }) : saveConcurrencyPreference({ cwd: ctx.cwd, kind, scope, value, projectTrusted: currentTrust(ctx) }).ok;
      if (scope === 'session') {
        if (!ok) {
          if (!this.store.awaitingFile(this.token)) return false;
          this.pendingLimits.set(kind, value);
          this.manager.refreshConcurrency();
          return 'temporary';
        }
        this.pendingLimits.delete(kind);
      }
      if (ok) this.manager.refreshConcurrency();
      return ok;
    },
  };
  close() { clearMainInvocation(this.id); this.manager.setConcurrencyResolver(undefined); this.store.unbind(this.token); this.store.close(); }
}
