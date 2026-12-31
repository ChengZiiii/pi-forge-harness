import { test, expect } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createProjectDocument, updateProjectDocument } from '../src/forge/workflows/project-work.ts';
import { freezeScope, inspectScope } from '../src/forge/workflows/goal-scope.ts';

test('document closure alone cannot mint Goal acceptance', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'forge-goal-scope-'));
  try {
    const plan = createProjectDocument(root, undefined, {kind:'plan',title:'p',definition:{tasks:[{text:'one',done:true}]}});
    const scope = freezeScope(root,[{path:plan.path,digest:plan.digest,stop:'accepted'}]);
    updateProjectDocument(root,undefined,plan,{notes:{closed:true,results:['self reported']}});
    expect(inspectScope(root,{projectViewRecords:()=>[]} as any,scope).failures.join(' ')).toMatch(/acceptance missing/);
  } finally { rmSync(root,{recursive:true,force:true}); }
});
