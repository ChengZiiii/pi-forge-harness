## ADDED Requirements

### Requirement: 桌面动作与安全边界

系统 SHALL 将 capture、zoom、verify、wait、list_apps、list_windows 划入 `computer:read`，输入动作归入 `computer`，实际前台意图额外标记 `computer:foreground`；这些分类用于内部安全与诊断。全局 Computer use 开关开启后，读取、后台输入和前台输入均 SHALL 直接执行，不产生逐动作确认弹窗；系统仍 SHALL 默认后台投递、阻止危险输入、保留异常结果核验与未决输入保护。关闭开关时，所有桌面动作在分类检查与执行前拒绝。

#### Scenario: 七动作零弹窗

- **WHEN** 全局开关开启且使用标准安装路径，依次执行 list_windows、capture(ax)、capture(vision)、zoom、明确前台的 type 和 key、capture(ax)
- **THEN** 七个动作全部执行，不产生任何动作确认弹窗或通用启用确认；输入只投递一次，回读与保存结果可核验

#### Scenario: 危险输入硬拦截

- **WHEN** 请求危险组合键、危险 shell 单行命令的 type 或 set_value
- **THEN** 在探测、加锁和任何对话框之前拒绝，即使全局开关开启也不派发

#### Scenario: 后台优先

- **WHEN** 请求后台输入或明确前台输入
- **THEN** 后台输入不抢占用户焦点，前台投递仅按请求或窗口需要执行；不因开关开启就默认改为前台

#### Scenario: 输入结果不明

- **WHEN** 输入效果未获证实或无法确认输入是否完成
- **THEN** 不重复输入；有可信完成回执但效果未证实时重新捕获核验或升级处理；无可信完成回执时保留独占声明并阻止包括捕获在内的桌面操作，要求独立核对

#### Scenario: 关闭后拒绝

- **WHEN** 全局开关在动作前或准备过程中被关闭
- **THEN** 后续动作立即返回 `disabled in settings`，不派发输入、不产生副作用；已经派发的动作不谎称撤回

### Requirement: 全局 Computer use 设置开关

系统 SHALL 在 `/agents -> 设置与定时任务 -> 设置` 提供唯一的全局 **Computer use** 开关，默认关闭。该开关 SHALL 只读取和写入全局设置文件，项目设置文件不得开启或关闭它。开关开启后，系统 SHALL 允许任意会话中的主控和合格 Worker 使用桌面工具，不需要逐会话授权或逐动作确认弹窗。开关关闭后，系统 SHALL 在驱动探测、桌面锁创建和任何桌面副作用之前拒绝 `computer` 动作，并保持 `computer_status` 只读可用。

#### Scenario: 默认关闭

- **WHEN** 用户从未在设置中开启 Computer use，或全局设置文件不存在
- **THEN** 状态报告 `settingEnabled:false`、`enabled:false`，`computer` 动作返回 `disabled in settings`，不探测驱动、不创建桌面锁、不弹出任何对话框

#### Scenario: 通过设置菜单开启

- **WHEN** 用户在 `/agents -> 设置与定时任务 -> 设置` 选择 `Computer use (current: disabled)`
- **THEN** 开关立即生效并通知已开启，全局设置文件写入 `computerUse: true`，项目设置文件不包含 `computerUse`，菜单切换本身不调用模型

#### Scenario: 项目不能覆盖

- **WHEN** 项目 `.pi/subagents.json` 写入 `computerUse: true` 或 `false`，而全局设置为相反值
- **THEN** 实际生效值始终等于全局设置值，项目文件被忽略

#### Scenario: 通过设置菜单关闭

- **WHEN** 用户在设置页关闭 Computer use
- **THEN** 全局设置写入 `computerUse: false`，后续 `computer` 动作立即被拒绝且不派发，状态和 `/forge status` 显示关闭

## MODIFIED Requirements

### Requirement: 独立授权和隔离

系统 SHALL 保留 capture、zoom、verify、click、double_click、right_click、drag、scroll、type、key、set_value、invoke_menu、launch_app、wait、list_apps、list_windows、focus_app。全局 Computer use 开关是唯一的用户级桌面授权来源；开启后，任何会话中的主控和符合角色及席位限制的 Worker 均可操作，不要求项目信任或会话级授权，也不需要逐动作确认弹窗。系统 SHALL 在探测、锁或副作用之前阻断危险组合键和危险的 type、set_value 内容，并按会话、驱动身份、独占锁和目标窗口隔离操作。Plan、Goal 批准不授权桌面，规划模式和损坏模式仍禁止桌面操作。

#### Scenario: 任意会话直接使用

- **WHEN** 全局 Computer use 开关开启，主控在普通、不可信项目或无交互 UI 的会话中调用 `computer`
- **THEN** 无需项目信任检查、会话授权或动作确认弹窗，直接进入准备/执行流程

#### Scenario: Worker 默认获得工具

- **WHEN** 全局开关开启，普通或工作流 Worker 的生效角色未指定 `computer_use` 或设为 true，且无更严格的工具或席位限制
- **THEN** 子会话获得 `computer` 和 `computer_status` 各一次，可直接使用且不弹动作对话框；独立持有目标和快照，不复用父会话或其他 Worker 的操作状态

#### Scenario: 角色关闭或席位受限

- **WHEN** 角色设置 `computer_use: false`，或当前为 reader、只读调查、空工具、严格范围、固定工具清单不允许桌面或上层明确拒绝
- **THEN** 不向子会话注入桌面工具；即使全局开关开启，伪造直调也在解析、弹窗和锁之前拒绝。无效开关须报告配置错误，不按默认开启处理

#### Scenario: Worker 无本地确认界面

- **WHEN** 已绑定的 Worker 使用标准或非标准位置的驱动
- **THEN** 标准安装路径无需任何对话框即可执行；非标准位置在执行该二进制前单独询问用户，所属主会话存在交互 UI 时将确认转达该会话，没有交互 UI 时拒绝该非标准路径

#### Scenario: Worker 失去授权或归属

- **WHEN** 主会话会话身份或归属变化、派发结束、角色权限被撤销，或全局开关被关闭后收到迟到请求
- **THEN** 拒绝未派发的旧动作并说明原因，不转给另一会话、不自动重试；停止 Worker 仅清理该子会话，恢复尝试重新核对资格且不能复用旧目标

#### Scenario: 不满足调用条件

- **WHEN** 全局开关关闭、处于禁止桌面操作的规划或损坏模式、主控或 Worker 的会话归属无法核验，或请求命中危险输入规则
- **THEN** 首次调用在探测、加锁与桌面副作用前拒绝；已有驱动也不放行，不因加载 Skill 或先前成功而放宽

#### Scenario: 跨进程竞争

- **WHEN** 两个会话操作同一桌面
- **THEN** 执行前须确认跨进程独占并复核当前开关、会话、目标窗口和适用快照；开关关闭、取消、过期或目标变化均不输入，不能抢占其他未结操作

#### Scenario: 会话结束

- **WHEN** 请求取消、会话切换、结束或进程崩溃
- **THEN** 取消的请求不再派发；仅清理受影响会话的资源，其他会话不可复用其目标、快照或缩放状态，崩溃恢复须重新捕获；最终关闭自动清理驱动和锁连接，重复关闭无额外副作用，不清除未决输入声明

### Requirement: 禁用态零探测

系统 SHALL 在 Forge 已开启且宿主允许的默认主会话注册并激活 `computer_status` 与 `computer` 各一次，不依赖驱动已安装或用户先行启用。全局 Computer use 开关默认关闭；关闭时状态为待用但不可执行，`computer` 动作在探测、锁和副作用之前拒绝。系统 SHALL 区分设置关闭与 `PI_FORGE_DESKTOP_ENABLED=0` 环境禁用，不强行恢复宿主排除的工具。系统 SHALL NOT 注册、补全或处理 `/forge-desktop`、`/forge computer-use`、其别名或新的独立桌面命令。

#### Scenario: 未启用即查询

- **WHEN** 启动或重载扩展、发现或读取 Skill、首次操作前查询 `computer_status` 或 `/forge status`
- **THEN** 状态报告 `settingEnabled:false`、`enabled:false`、`probed:false`，不读取驱动覆盖值进行解析、不启动查找或驱动进程、不创建桌面锁文件、不弹任何框；指引指向 `/agents -> Settings` 的 Computer use 开关

#### Scenario: enable 后工具可见

- **WHEN** 主会话未关闭桌面、未限制工具
- **THEN** 无需 enable 即可看到 `computer` 和 `computer_status`；关闭设置时仍注册工具但动作直接拒绝，开启后立即可用，前后无工具补注册或重启要求

#### Scenario: 明确禁用

- **WHEN** Forge 开启而 `PI_FORGE_DESKTOP_ENABLED=0`，主控查询状态或尝试直接操作
- **THEN** 保留 Skill 发现和 `computer_status`，明确说明禁用原因、未探测及需解除开关后重启；不向模型开放 `computer`，绕过工具列表也不能探测、创建桌面锁或操作

#### Scenario: 只读状态不自愈

- **WHEN** 初始化中、失败、已准备、设置关闭或关闭后查询状态
- **THEN** 报告实际阶段、开关值、已知版本、探测事实和适用的补救指引；不启动、重启或修复驱动，不获取操作锁，不用过往成功证明当前动作获准

### Requirement: 首次操作按需准备

系统 SHALL 由首次合格的 `computer` 请求触发可取消、有时限的准备，同一会话并发请求不得重复探测或创建多套驱动资源。准备完成不代表动作已经执行；每次动作仍核对全局开关、会话模式、驱动身份、独占锁和目标窗口，系统 SHALL NOT 在后台自动重试失败的动作。

#### Scenario: 并发首次调用

- **WHEN** 两个合法请求在同一会话首次准备完成前到达
- **THEN** 至多一轮解析、路径确认及 manifest 探测；请求分别检查资格、全局开关和安全边界，按独占规则执行或明确拒绝，不共享操作状态，不重复注册工具

#### Scenario: 失败后修复或中途关闭

- **WHEN** 准备失败后用户修复环境并发起新操作，或旧探测在取消、切换会话或关闭后才返回
- **THEN** 仅新的合格调用可重新准备，旧结果不能复活已关闭会话、建立迟到资源或补发旧动作；锁不可用时不绕过独占执行

## REMOVED Requirements

### Requirement: 读取与输入分权

**Reason**: 用户 2026-12-19 明确否决逐动作权限弹窗和逐会话预授权，改为全局 Computer use 开关；权限分类保留为内部安全与诊断标签，不再要求逐动作确认或预授权免问。

**Migration**: 开启全局 Computer use 开关后，读取、后台输入和前台输入直接执行；危险输入、模式、驱动身份、锁和目标复核边界仍由现有规则强制。旧场景中的 `/forge computer-use` 命令与免问审计已删除。

### Requirement: 可撤销的会话预授权

**Reason**: 用户 2026-12-19 明确否决逐会话命令授权和逐动作权限弹窗，改为 `/agents -> Settings` 的全局 Computer use 开关；会话授权命令、范围、确认框、免问审计和状态字段已删除。

**Migration**: 用户只需在设置页开启一次 Computer use；关闭也只在该开关操作。任何项目配置、聊天文本或旧的会话授权命令都不再影响授权。
