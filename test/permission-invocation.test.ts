import { describe, expect, it } from 'vitest';
import { resolveInvocationPermission } from '../src/forge/permission-invocation.js';
import type { ResolvedPermission } from '../src/forge/permission-mode.js';

const saved: ResolvedPermission = { mode: 'readOnly', source: 'session', legacy: false, sessionMemory: true };

describe('main invocation permission', () => {
  it.each(['print', 'json'] as const)('uses transient full YOLO for %s', mode => {
    expect(resolveInvocationPermission(saved, mode)).toEqual({ mode: 'yolo', source: 'runtime', legacy: false, sessionMemory: false });
    expect(saved).toEqual({ mode: 'readOnly', source: 'session', legacy: false, sessionMemory: true });
  });
  it.each(['tui', 'rpc', undefined] as const)('retains saved permission for %s', mode => {
    expect(resolveInvocationPermission(saved, mode)).toEqual(saved);
  });
});
