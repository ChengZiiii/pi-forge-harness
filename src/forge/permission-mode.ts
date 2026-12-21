import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getAgentDir } from '@earendil-works/pi-coding-agent';

export type PermissionMode = 'standard' | 'session' | 'readOnly' | 'yolo';

/** Never consult merged project settings for an automatic approval. */
export function readPermissionMode(): PermissionMode {
  try {
    const file = join(getAgentDir(), 'forgeharness.json');
    const info = lstatSync(file);
    if (!info.isFile() || info.nlink !== 1 || info.size > 1_048_576) return 'standard';
    const mode = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')).permissionMode;
    if (mode === 'session' || mode === 'readOnly' || mode === 'yolo') return mode;
  } catch { /* Missing or invalid global settings never grant access. */ }
  return 'standard';
}
