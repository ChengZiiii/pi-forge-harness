# desktop-use Specification

## Purpose
在同一 Pi Forge 包内提供按需使用的原生桌面能力，让用户在明确目标和独立授权下核验真实应用，并避免会话之间误投输入或泄露敏感信息。

## Requirements

### Requirement: 可选驱动与操作说明
系统 SHALL 同包交付 computer_status、computer 和 computer-use Skill。首次操作前加载说明，仅用于真实桌面需求，不代替文件、Shell 或网页工具。

#### Scenario: 驱动异常
- **WHEN** 本地 cua-driver manifest 缺失或版本不符，或首次连接 tools/list 不兼容
- **THEN** 缺失或版本不符仅提供诊断，协议不符拒绝操作，不联网探测或自动安装升级，普通编程不受影响

### Requirement: 独立授权和隔离
系统 SHALL 保留 capture、zoom、verify、click、double_click、right_click、drag、scroll、type、key、set_value、invoke_menu、launch_app、wait、list_apps、list_windows、focus_app。危险输入审批前拒绝，逐动作检查输入权限，后台与前台分权。

#### Scenario: 跨进程竞争
- **WHEN** 两个会话操作同一桌面且一方等待审批
- **THEN** 等待者不占操作锁，执行前须确认跨进程独占并复核会话、窗口和快照；审批缺失、不可信、拒绝、过期或目标变化均不输入。Plan、Goal 批准不授权桌面，Worker 须显式获权

#### Scenario: 会话结束
- **WHEN** 会话取消、结束或崩溃
- **THEN** 只清理本会话，其他会话不可复用其目标、快照或缩放状态，崩溃恢复须重新捕获

### Requirement: 可核验的图像结果
系统 SHALL 向模型传递图像、缩放元数据、元素 token 和局部坐标，区分 done、verify_fresh_state、escalate。

#### Scenario: 输入结果不明
- **WHEN** 已授权验证 Worker 操作后结果不确定
- **THEN** 不重复输入，重新捕获核验或升级处理，仅阻塞相关检查；向原任务返回可审查断言，公共账本默认不含截图和敏感输入

### Requirement: 禁用态零探测

系统 SHALL 在桌面能力未通过可信 `/forge-desktop enable` 启用时，不解析、不启动、不探测驱动；`computer_status` SHALL 只报告 disabled/未探测状态与补救指引，不产生驱动进程或文件副作用。

#### Scenario: 未启用即查询

- **WHEN** 会话未执行 enable 而直接调用 computer_status
- **THEN** 返回 `enabled:false`、`probed:false` 与"desktop is not enabled; not probed"指引，OPENCODE_CUA_DRIVER_CMD 不被读取执行，不出现驱动子进程

#### Scenario: enable 后工具可见

- **WHEN** 用户在可信项目交互确认 enable（非标准驱动位置须额外确认）
- **THEN** computer 工具经 setActiveTools 对模型可见，后续动作按权限类逐动作确认

### Requirement: 读取与输入分权

系统 SHALL 将 capture、zoom、verify、wait、list_apps、list_windows 划入 computer:read 权限类，逐动作独立确认；type、key 等输入动作 SHALL 每次同时取得 computer:foreground 与 computer 两个确认后方可执行。

#### Scenario: 七调用十确认

- **WHEN** 启用后依次执行 list_windows、capture(ax)、capture(vision)、zoom、type、key、capture(ax)
- **THEN** 产生 1 次 enable 确认、5 次 computer:read 确认、4 次 computer/computer:foreground 输入类确认，合计 10 次，缺任一确认则对应动作不执行

### Requirement: 驱动命令可信解析

系统 SHALL 通过可信解析确定驱动命令；项目目录或会话可控路径不得注入驱动可执行文件，非标准位置须经用户确认。

#### Scenario: 非标准位置

- **WHEN** 驱动命令指向非标准安装位置
- **THEN** enable 弹出"Enable desktop driver from a non-standard location?"确认，拒绝则不启用且不执行该命令
