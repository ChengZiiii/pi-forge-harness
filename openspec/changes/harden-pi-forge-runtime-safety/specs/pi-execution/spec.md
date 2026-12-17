# pi-execution 差量

## ADDED Requirements

### Requirement: 主开关与就绪围栏

系统 SHALL 提供扩展级主开关；关闭时 SHALL NOT 加载 `node:sqlite` 等重依赖、SHALL NOT 注册或激活任何 forge 工具。派发与工具执行 SHALL 校验运行时就绪与控制代次（epoch），过期代次 SHALL 拒绝执行。

#### Scenario: 开关关闭即轻载

- **WHEN** ForgeRuntime.enabled() 为假
- **THEN** 入口在加载 extension-main 前返回，不创建 SQLite 账本/锁文件，不出现 forge 命令或工具

#### Scenario: 过期代次

- **WHEN** 派发或工具调用携带的代次已过期
- **THEN** 拒绝执行并说明原因，不产生子会话或写副作用

### Requirement: 席位工具面不回升

系统 SHALL 按席位固定工具面：reader 席位仅 read 类工具；自定义 agent 配置 SHALL 经同一校验，不得使受限席位重新获得写、Shell 或派发工具；工具参数逐调用校验后才派发。

#### Scenario: reader 席位实测

- **WHEN** 以 reader 席位派发子会话
- **THEN** 子会话工具面恰为 read（无 bash/write/agent），参数校验失败的调用在副作用前拒绝

### Requirement: 取消须确认后代

有界检查（run-check）取消或超时后，系统 SHALL 确认后代进程已终止才可判定停写；无法确认时 SHALL 标记未知并保留冲突声明。

#### Scenario: 后代存活

- **WHEN** 检查进程被取消但其子进程仍可能存活
- **THEN** 结果不判停写，保持占用/冲突状态直到确认或披露阻塞

### Requirement: 禁用态诊断不改配置

`/forge` 系列命令 SHALL 在开关关闭时给出诊断信息，SHALL NOT 修改用户全局配置或真实 `~/.pi` 安装。

#### Scenario: 关闭态查询

- **WHEN** 开关关闭时调用 forge 命令或状态查询
- **THEN** 返回禁用原因与启用指引，配置文件与安装目录不变
