# desktop-use 差量

## ADDED Requirements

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
