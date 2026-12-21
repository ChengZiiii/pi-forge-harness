import { writeFileSync, readFileSync } from 'node:fs';
import { writeWorkFixture } from 'file:///C:/Users/Soren/Desktop/AgentWorkCommon/opencode_plugin_dev/pi-forge-release/tests/offline/bounded-shell-lib.mjs';
const work = process.env.PI_INTERACTIVE_WORK;
writeWorkFixture(work);const helper=work+'/helpers/build.mjs';writeFileSync(helper,readFileSync(helper,'utf8').replace('Math.min(seconds, 25)','Math.min(seconds, 300)'));
// BG ???scripts.build ??? bg ?????????? npm run build ???
// ??? START/TICK?????????? npm run build?
const scenario = process.env.PI_INTERACTIVE_SCENARIO || '';
if (scenario.startsWith('BG_BUILD_')) {
  const logName = scenario === 'BG_BUILD_DENY' ? 'build-bg2.log' : 'build-bg.log';
  const logPath = (process.env.PI_INTERACTIVE_EVIDENCE + '\\' + logName).replaceAll('\\', '\\\\');
  const pkgPath = work + '\\package.json';
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  pkg.scripts.build = 'node helpers/build.mjs bg ' + logPath + ' 300';
  writeFileSync(pkgPath, JSON.stringify(pkg, null, 2), 'utf8');
}
console.log('fixture ready');
