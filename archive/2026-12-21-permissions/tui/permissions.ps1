# launcher-interactive.ps1 — 真·交互式 Pi TUI 验收启动器（非 RPC，tasks 6.5/6.6 人工体验腿）。
# 在 Windows Terminal / PowerShell 中运行：
#   powershell -NoProfile -ExecutionPolicy Bypass -File archive\2026-12-21-shell\rpc\launcher-interactive.ps1 -Scenario HELLO
# 常用变体：
#   -Language zh                      中文模式（写隔离 forgeharness.json，不动全局）
#   -Dist <候选dist路径>               覆盖默认 dist（如 dist2\index.js 对照包）
#   -PiArgsExtra "--no-session"       附加 Pi 参数
# 场景清单与输入表见同目录 README.md。
# 隔离：HOME/USERPROFILE/APPDATA/LOCALAPPDATA/TEMP/TMP/XDG_* -> 独立临时根；
#       PI_CODING_AGENT_DIR / PI_FORGE_DATA_DIR / 会话目录全部隔离；
#       network-guard.cjs 预加载拦截非回环网络；offline-script provider 零真实模型。
# 红线：不改全局配置、不触生产 daemon；叶子进程自带硬停窗口自停，本脚本不做
#       任何按旧 PID 的清理杀进程（无盲杀）；每个场景一个独立隔离环境。

param(
  [Parameter(Mandatory = $true)][string]$Scenario,
  [string]$Pi = $env:PI_CMD,
  [string]$Language = '',
  [string]$Dist = '',
  [string]$PiArgsExtra = ''
)

$ErrorActionPreference = 'Stop'

$repo = (Resolve-Path (Join-Path $PSScriptRoot '..\..\..')).Path
$offline = Join-Path $repo 'tests\offline'
if ($Dist) {
  $dist = if ([System.IO.Path]::IsPathRooted($Dist)) { $Dist } else { Join-Path $repo $Dist }
} else {
  $dist = Join-Path $repo 'dist\index.js'
}
if (-not (Test-Path $dist)) { throw "dist 不存在：$dist（TUI 腿由打包产物验证；可用 -Dist 指定候选路径）" }
if (-not $Pi) { $Pi = Join-Path $env:USERPROFILE '.pi\agent\bin\pi.cmd' }
if (-not (Test-Path $Pi)) { throw "Pi 不存在：$Pi" }

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$sessionTag = "$Scenario-$stamp"
$outDir = Join-Path $PSScriptRoot "interactive-$sessionTag"
New-Item -ItemType Directory -Force -Path $outDir | Out-Null

# --- 隔离环境 ---
$tmpRoot = Join-Path $env:TEMP "pi-forge-interactive-$sessionTag"
$agentDir = Join-Path $tmpRoot 'agent'
$workDir = Join-Path $tmpRoot 'work'
$evidenceDir = Join-Path $tmpRoot 'evidence'
foreach ($d in @($agentDir, (Join-Path $tmpRoot 'tmp'), (Join-Path $tmpRoot 'sessions'), (Join-Path $tmpRoot 'forge'), $workDir, $evidenceDir)) {
  New-Item -ItemType Directory -Force -Path $d | Out-Null
}

$networkGuard = Join-Path $offline 'network-guard.cjs'
$isoEnv = [ordered]@{}
$isoEnv['HOME'] = $tmpRoot
$isoEnv['USERPROFILE'] = $tmpRoot
$isoEnv['APPDATA'] = $tmpRoot
$isoEnv['LOCALAPPDATA'] = $tmpRoot
$isoEnv['TEMP'] = Join-Path $tmpRoot 'tmp'
$isoEnv['TMP'] = Join-Path $tmpRoot 'tmp'
$isoEnv['XDG_CONFIG_HOME'] = $tmpRoot
$isoEnv['XDG_DATA_HOME'] = $tmpRoot
$isoEnv['XDG_STATE_HOME'] = $tmpRoot
$isoEnv['XDG_CACHE_HOME'] = $tmpRoot
$isoEnv['PI_CODING_AGENT_DIR'] = $agentDir
$isoEnv['PI_CODING_AGENT_SESSION_DIR'] = Join-Path $tmpRoot 'sessions'
$isoEnv['PI_FORGE_DATA_DIR'] = Join-Path $tmpRoot 'forge'
$isoEnv['PI_OFFLINE'] = '1'
$isoEnv['PI_CMD'] = $Pi
$isoEnv['OFFLINE_NETWORK_LOG'] = Join-Path $tmpRoot 'network.jsonl'
$isoEnv['NODE_OPTIONS'] = '--require="' + ($networkGuard -replace '\\', '/') + '"'
# 交互场景路由与审计（interactive-provider.mjs 读取）
$isoEnv['PI_INTERACTIVE_SCENARIO'] = $Scenario
$isoEnv['PI_INTERACTIVE_LOG'] = Join-Path $outDir 'provider-audit.jsonl'
$isoEnv['PI_INTERACTIVE_EVIDENCE'] = $evidenceDir
$isoEnv['PI_INTERACTIVE_WORK'] = $workDir
# Loopback scripted-provider port: the TUI main session AND worker children
# (extensions:false, fresh runtime from models.json) both call the provider
# over HTTP on this exact port; network-guard allows only this port. npm is
# kept offline so its update notifier cannot emit stray socket attempts.
$probe = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
$probe.Start()
$providerPort = $probe.LocalEndpoint.Port
$probe.Stop()
$isoEnv['PI_INTERACTIVE_PROVIDER_PORT'] = "$providerPort"
$isoEnv['OFFLINE_LOCAL_PORT'] = "$providerPort"
$isoEnv['NO_UPDATE_NOTIFIER'] = '1'
$isoEnv['NPM_CONFIG_UPDATE_NOTIFIER'] = 'false'
$isoEnv['NPM_CONFIG_OFFLINE'] = 'true'

# settings / models / 角色夹具（与 RPC 腿一致；ASCII 写出避免编码事故）
Set-Content -Encoding ASCII -Path (Join-Path $agentDir 'settings.json') -Value '{"defaultProjectTrust":"always"}'
$models = [ordered]@{
  providers = [ordered]@{
    'offline-script' = [ordered]@{
      baseUrl = "http://127.0.0.1:$providerPort/v1"
      apiKey  = 'offline-only'
      api     = 'openai-completions'
      models  = @([ordered]@{ id = 'script'; name = 'Script'; reasoning = $false; input = @('text'); cost = [ordered]@{ input = 0; output = 0; cacheRead = 0; cacheWrite = 0 }; contextWindow = 1000000; maxTokens = 512 })
    }
  }
}
Set-Content -Encoding ASCII -Path (Join-Path $agentDir 'models.json') -Value (ConvertTo-Json $models -Depth 6)
$agentsDir = Join-Path $agentDir 'agents'
New-Item -ItemType Directory -Force -Path $agentsDir | Out-Null
Set-Content -Encoding UTF8 -Path (Join-Path $agentsDir 'shell-worker.md') -Value "---`nname: shell-worker`ndescription: Bounded shell allowed worker fixture`ntools: read, bash, echo_test`nextensions: false`nskills: false`n---`nFollow the scripted fixture task and return a short final text.`n"
Set-Content -Encoding UTF8 -Path (Join-Path $agentsDir 'shell-reader.md') -Value "---`nname: shell-reader`ndescription: Read-only worker without shell fixture`ntools: read`nextensions: false`nskills: false`n---`nReturn the scripted read-only result without calling shell tools.`n"
Set-Content -Encoding UTF8 -Path (Join-Path $agentsDir 'shell-denied.md') -Value "---`nname: shell-denied`ndescription: Worker with Bash explicitly disallowed fixture`ntools: read, bash`ndisallowed_tools: bash`nextensions: false`nskills: false`n---`nReturn the scripted result; Bash must not be available.`n"
Set-Content -Encoding UTF8 -Path (Join-Path $agentsDir 'shell-explore.md') -Value "---`nname: shell-explore`ndescription: Read-only exploration role fixture`ntools: read, grep, find`nextensions: false`nskills: false`n---`nUse read, grep and find only; return a short result.`n"

$ext = Join-Path $agentDir 'echo.mjs'
Set-Content -Encoding ASCII -Path $ext -Value 'export default function (pi) { pi.registerTool({name:"echo_test",label:"Echo",description:"Echo",parameters:{type:"object"},execute(){return {content:[]};}}); }'
$reg = @{name='trusted-echo';path='echo.mjs';sha256=(Get-FileHash $ext).Hash.ToLowerInvariant();roles=@('shell-worker')}
Set-Content -Encoding ASCII -Path (Join-Path $agentDir 'forgeharness.json') -Value (ConvertTo-Json @{language=$(if ($Language -eq 'zh') {'zh'} else {'en'});workerExtensions=@($reg)} -Depth 5)
foreach ($kv in $isoEnv.GetEnumerator()) { [Environment]::SetEnvironmentVariable($kv.Key, $kv.Value, 'Process') }
$offlineUrl = 'file:///' + (($offline -replace '\\', '/') )
$fixtureScript = Join-Path $outDir 'make-fixture.mjs'
@"
import { writeFileSync, readFileSync } from 'node:fs';
import { writeWorkFixture } from '$offlineUrl/bounded-shell-lib.mjs';
const work = process.env.PI_INTERACTIVE_WORK;
writeWorkFixture(work);const helper=work+'/helpers/build.mjs';writeFileSync(helper,readFileSync(helper,'utf8').replace('Math.min(seconds, 25)','Math.min(seconds, 300)'));
// BG 场景：scripts.build 必须带 bg 参数与证据路径，否则 npm run build 后台腿
// 不会写 START/TICK。模型侧命令统一仍是 npm run build。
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
"@ | Set-Content -Encoding ASCII $fixtureScript
$null = & node $fixtureScript 2>&1
if ($LASTEXITCODE -ne 0) { throw "夹具生成失败，详见 $outDir" }

# --- 会话元数据留档 ---
@{
  stamp       = $stamp
  scenario    = $Scenario
  language    = $(if ($Language) { $Language } else { 'en(default)' })
  pi          = $Pi
  dist        = $dist
  isoRoot     = $tmpRoot
  providerPort = $providerPort
  workDir     = $workDir
  evidenceDir = $evidenceDir
  auditLog    = $isoEnv['PI_INTERACTIVE_LOG']
} | ConvertTo-Json | Set-Content -Encoding UTF8 (Join-Path $outDir 'session-meta.json')

Write-Host "=== 交互场景 $Scenario 启动（隔离根 $tmpRoot）===" -ForegroundColor Cyan
Write-Host "工作目录: $workDir"
Write-Host "证据目录: $evidenceDir"
Write-Host "审计日志: $($isoEnv['PI_INTERACTIVE_LOG'])"
Write-Host "在 TUI 中按两次 Ctrl+C 或输入 /exit 退出；退出后本脚本仅做只读收尾（无杀进程）。" -ForegroundColor DarkCyan

# --- 启动真 TUI（cmd /d /s /c 引号形制与 tests/offline/rpc-harness.mjs 相同） ---
$inner = "`"$Pi`" --provider offline-script --model script --extension `"$dist`" --extension `"$offline\interactive-provider.mjs`""
if ($PiArgsExtra) { $inner = $inner + ' ' + $PiArgsExtra }
$proc = Start-Process -FilePath 'cmd.exe' -ArgumentList @('/d', '/s', '/c', "`"$inner`"") -WorkingDirectory $workDir -NoNewWindow -PassThru
try { Wait-Process -Id $proc.Id -ErrorAction SilentlyContinue } catch { }

# --- 只读收尾：不杀进程。叶子 writer 有 120s 硬停自停；这里仅清点证据。 ---
$evidenceFiles = @('tui-cancel.log','tui-silent.log','tui-terminate.log','tui-progress.log','build-bg.log','build-bg2.log')
$evidenceSummary = foreach ($name in $evidenceFiles) {
  $p = Join-Path $evidenceDir $name
  if (Test-Path $p) {
    $rows = Get-Content $p | ForEach-Object { ($_ -split '\s+')[0] } | Group-Object | ForEach-Object { "$($_.Name)=$($_.Count)" }
    [pscustomobject]@{ file = $name; lines = ($rows -join ' ') }
  } else {
    [pscustomobject]@{ file = $name; lines = 'absent' }
  }
}
$evidenceSummary | Format-Table -AutoSize | Out-String | Write-Host

Write-Host "场景 $Scenario 结束。请把 $outDir、截图与 $evidenceDir 拷贝到 archive\2026-12-21-shell\rpc\interactive-results\$sessionTag\ 留档。" -ForegroundColor Green
