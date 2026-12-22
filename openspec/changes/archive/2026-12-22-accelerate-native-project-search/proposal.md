## Why

用户在另一台机器测得 427 文件 369/91ms、8643 文件 5004/264ms（Forge 0.5.0/rg，分别 739、258 命中）。消除逐文件 spawn 后，JS 遍历与正文搬运仍昂贵；glob 改变忽略处理，显式链接根和并发 Git Bash 也有实战反馈。

## What Changes

- 0.5.1 第三项。为 grep 和 find 增加可证明范围与结果正确的快速执行路径，保留授权批量与无原生引擎降级；按真实端到端计时验收。
- **BREAKING**：显式链接根在 follow:false 下不再自动跟随；grep 的 glob 只缩小候选范围，不再隐式跳过忽略规则。给出迁移说明。
- 区分完整文本无命中、排除二进制和部分搜索；调查 Windows 并发启动错误，提供可验证的串行兼容策略，不重放命令。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `pi-execution`: 大工程搜索的引擎选择、过滤、反馈与 Windows 启动可靠性。

## Impact

限同名工具、Worker、执行器和诊断。非目标：放宽目录权限、修改系统 Git、将一般用户命令改写为搜索、禁用并发任务或提高超时掩盖慢扫描。

## Depends on

承接 `bound-shell-and-accelerate-search` 的时限与正确性要求、`unify-worker-harness-runtime` 的执行总约定和 `unify-tools-and-permission-modes` 的授权判定；仅新增可独立合并的要求，不复制覆盖前置增量。与前两项同版交付。
