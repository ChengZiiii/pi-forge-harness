## Why

pi-forge-harness@0.1.0 发布后复审发现三类运行时安全隐患：禁用态仍加载 `node:sqlite` 并可被未经 `enable` 的会话探测桌面驱动；Worker 派发链对工具面与参数缺少逐调用校验；桌面输入授权在读取类动作与输入类动作之间未分权（每动作确认缺失），且 log/账本可能残留敏感截图或参数。这些问题不需要新功能，只需要在不改版本号、不重新发布的前提下收紧执行边界。

## What Changes

- S0/P0：新增 `ForgeRuntime` 主开关与就绪/代次（epoch）围栏；入口先判开关再加载其余扩展（`extension-main` 拆分），`node:sqlite` 改为首次访问时经 `createRequire` 懒加载；工具注册后按需 `setActiveTools` 激活，禁用态 `computer_status` 不探测驱动。
- P1：桌面 `computer:read` 独立权限类（读取类动作逐动作确认、输入类动作 computer + computer:foreground 双确认）、驱动可信路径解析（非标准位置须确认）、`forge` 文件/搜索工具路径规范化与越界拒绝、run-check 取消须确认后代进程、debug 捕获脱敏、agent 工具参数校验与 reader 席位不可回升写工具。
- P2：账本 retention dry-run 与 `backupTo`、调度唤醒去重与授权记录、工作流 tick 不再全量加载 workflow JSON、命令输出补版本/状态诊断。
- 回归：新增 `test/runtime-guards.test.ts` 等单测与 `tests/offline/` 真 Pi RPC 夹具（surface、desktop-real、runtime-faults、hardened-env 等）覆盖上述行为；全部自动化仅本地脚本/loopback Provider，零真实模型 token。
- 不发布：版本保持 0.1.0，不 npm publish，不替换用户真实安装；正式发布物 `artifacts/pi-forge-harness-0.1.0-39a6…tgz` 原样保留，验证用候选 tgz 另存于 `artifacts/`。

## Capabilities

### Modified Capabilities

- `pi-execution`: 主开关与就绪围栏、派发参数校验、reader 工具面不回升、有界检查取消确认后代。
- `desktop-use`: computer:read 分权与逐动作确认、禁用态不探测、可信驱动解析、账本脱敏。
- `forge-workflows`: 调度唤醒去重、tick 不全量读 workflow JSON、命令版本/状态诊断、draft 批准与撤销记账。

## Impact

Depends on: 已归档的 `migrate-forge-to-pi`（本 change 在其产物上加固）。改动范围：`src/`（21 个既有文件修改、4 个新增）、`test/` 与 `tests/offline/` 回归、`source-inventory.json` hardening 分节、`docs/migration-audit.md`。风险：行为收紧可能影响依赖旧宽松行为的调用方（已按规格逐条回归）；宿主 jiti 别名要求入口静态 import（已修复并在打包链路验证）。验证全链路见 tasks.md；任何未竟项按 D6 记账。
