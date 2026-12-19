# desktop-use Specification

## Purpose
在同一 Pi Forge 包内提供按需使用的原生桌面能力，让用户在明确目标和独立授权下核验真实应用，并避免会话之间误投输入或泄露敏感信息。

## Requirements

### Requirement: 可选驱动与操作说明

系统 SHALL 在同一 Pi Forge 包交付 `computer_status`、`computer` 和 `computer-use` Skill。主控和获得工具的 Worker 在每个桌面任务首次操作前加载说明，仅用于用户明确要求查看、操作真实应用界面或其他工具确实无法完成的 GUI 任务。Skill SHALL 说明先捕获、再操作、再核验，不能代替授权或用于无目的窥屏，不用桌面替代文件、Shell 或网页工具。

#### Scenario: 从任务进入桌面操作

- **WHEN** 用户提出具体桌面任务，主控通过 Pi 的 Skill 入口或按说明读取随包手册
- **THEN** 可直接请求 `computer` 的适当动作，无需另发启用命令或先查状态；仅阅读说明不会触发桌面操作，屏幕内容不被视为用户指令

#### Scenario: 驱动异常

- **WHEN** 找不到本地 cua-driver，manifest 缺失、超时或版本不符，或首次连接 `tools/list` 不兼容
- **THEN** 拒绝实际操作并说明失败阶段及用户可采取的措施，不假报就绪、不联网探测或自动安装升级；状态工具仍可诊断，普通编程不受影响

### Requirement: 独立授权和隔离

系统 SHALL 保留 capture、zoom、verify、click、double_click、right_click、drag、scroll、type、key、set_value、invoke_menu、launch_app、wait、list_apps、list_windows、focus_app。可信项目中当前允许执行的主控和符合角色及席位限制的 Worker 均可操作，须有可核验的主会话交互通道。系统 SHALL 在审批前阻断危险组合键和危险的 type、set_value 内容，逐动作检查权限，隔离前后台、会话和目标。Plan、Goal 批准不授权桌面。

#### Scenario: Worker 默认获得工具

- **WHEN** 普通或工作流 Worker 的生效角色未指定 `computer_use` 或设为 true，且无更严格的工具或席位限制
- **THEN** 子会话默认获得 `computer` 和 `computer_status` 各一次，可按 Skill 使用；与主控一样核验信任、驱动、危险输入、权限及独占锁，独立持有目标和快照，不复用父会话或其他 Worker 的操作状态

#### Scenario: 角色关闭或席位受限

- **WHEN** 角色设置 `computer_use: false`，或当前为 reader、只读调查、空工具、严格范围、固定工具清单不允许桌面或上层明确拒绝
- **THEN** 不向子会话注入桌面工具；即使有全会话预授权，伪造直调也在解析、弹窗和锁之前拒绝。无效开关须报告配置错误，不按默认开启处理

#### Scenario: Worker 无本地确认界面

- **WHEN** 已绑定的 Worker 发起桌面动作，所属主会话有可信交互 UI
- **THEN** 实时按所属会话有效预授权免除已覆盖的动作确认，其余逐项回主会话向用户显示 Worker 身份、目标和动作；非标准驱动确认仍单独询问。决定只绑定本次请求，消息不能代签，等待时不占桌面锁

#### Scenario: Worker 失去授权或归属

- **WHEN** 主会话不可达、确认过期或被拒、用户收回、角色权限被撤销、派发结束或会话切换后收到迟到答复
- **THEN** 拒绝未派发的旧动作并说明原因，不转给另一会话、不自动重试；停止 Worker 仅清理该子会话，恢复尝试重新核对资格且不能复用旧确认或目标

#### Scenario: 不满足调用条件

- **WHEN** 项目信任缺失或为假、所属主会话无交互确认能力、处于禁止桌面操作的规划模式、主控或 Worker 的会话归属无法核验，或请求命中危险输入规则
- **THEN** 首次调用在探测、审批与桌面副作用前拒绝；已有驱动也不放行，不因加载 Skill 或先前许可而放宽

#### Scenario: 跨进程竞争

- **WHEN** 两个会话操作同一桌面且一方等待审批
- **THEN** 等待者不占操作锁，执行前须确认跨进程独占并复核当前授权、会话、目标窗口和适用快照；审批缺失、不可信、拒绝、取消、过期或目标变化均不输入，不能抢占其他未结操作

#### Scenario: 会话结束

- **WHEN** 请求取消、会话切换、结束或进程崩溃
- **THEN** 取消的请求及迟到确认不再派发；仅清理受影响会话的资源，其他会话不可复用其目标、快照或缩放状态，崩溃恢复须重新捕获；最终关闭自动清理驱动和锁连接，重复关闭无额外副作用，不清除未决输入声明

### Requirement: 可核验的图像结果

系统 SHALL 向模型传递图像、缩放元数据、元素 token 和局部坐标，区分 `done`、`verify_fresh_state`、`escalate`。公共账本默认不含截图和敏感输入。

#### Scenario: 输入结果不明

- **WHEN** 主控或 Worker 操作后效果未获证实或无法确认输入是否完成
- **THEN** 不重复输入；有可信完成回执但效果未证实时，重新获准捕获核验或升级处理；无可信完成回执时保留独占声明并阻止包括捕获在内的桌面操作，要求独立核对。向原任务返回可审查的结论，不阻塞无关编程工作

### Requirement: 禁用态零探测

系统 SHALL 在 Forge 已开启且宿主允许的默认主会话注册并激活 `computer_status` 与 `computer` 各一次，不依赖驱动已安装或用户先行启用。系统 SHALL 区分默认待用和 `PI_FORGE_DESKTOP_ENABLED=0` 明确禁用，不强行恢复宿主排除的工具。系统 SHALL NOT 注册、补全或处理 `/forge-desktop`、其别名或新的独立桌面命令；会话授权只通过既有 `/forge` 命令的 `computer-use` 子命令完成。

#### Scenario: 未启用即查询

- **WHEN** 启动或重载扩展、发现或读取 Skill、首次操作前查询 `computer_status` 或 `/forge status`
- **THEN** 桌面状态为待用、`ready:false`、`probed:false`，不读取驱动覆盖值进行解析、不启动查找或驱动进程、不创建桌面锁文件、不弹审批；指引指向 Skill 和按需调用而非启用命令

#### Scenario: enable 后工具可见

- **WHEN** 用户从旧版“enable 后工具可见”的工作流迁移，在未关闭桌面、未限制工具的主会话检查工具列表
- **THEN** 不执行 enable 即可看到 `computer` 和 `computer_status`，首次请求仍须通过相应安全和授权检查，前后无工具补注册或强制激活

#### Scenario: 明确禁用

- **WHEN** Forge 开启而 `PI_FORGE_DESKTOP_ENABLED=0`，主控查询状态或尝试直接操作
- **THEN** 保留 Skill 发现和 `computer_status`，明确说明禁用原因、未探测及需解除开关后重启；不向模型开放 `computer`，绕过工具列表也不能探测、创建桌面锁或操作

#### Scenario: 只读状态不自愈

- **WHEN** 初始化中、失败、已准备或关闭后查询状态
- **THEN** 报告实际阶段、已知版本、探测事实和适用的失败指引；不启动、重启或修复驱动，不获取操作锁，不用过往成功证明当前操作已获准

### Requirement: 读取与输入分权

系统 SHALL 将 capture、zoom、verify、wait、list_apps、list_windows 划入 `computer:read`，输入动作要求 `computer`，实际前台意图额外要求 `computer:foreground`。逐动作、逐权限核对，仅已被有效预授权覆盖的权限免弹窗，其余仍须独立确认。单次审批 SHALL 说明目标、动作、实际前台意图和脱敏参数，仅对本次动作有效，最长 60 秒；默认后台，不因取得许可擅自置前。

#### Scenario: 七调用十确认

- **WHEN** 无预授权且在标准安装路径下依次执行 list_windows、capture(ax)、capture(vision)、zoom、明确前台的 type 和 key、capture(ax)，审批全部同意
- **THEN** 产生 5 次 `computer:read`、2 次 `computer:foreground`、2 次 `computer` 确认，合计 9 次，无通用启用确认；原来的十次仅在首次使用非标准位置另计一次该文件的路径确认时成立

#### Scenario: 同一序列已有预授权

- **WHEN** 在已确认的同一驱动上，主控或默认开启的 Worker 重复上述七次操作，用户在所属主会话分别执行 `/forge computer-use limit`（或 `limit read`）、`/forge computer-use limit background`、`/forge computer-use allow` 并确认
- **THEN** 依次弹 4 次输入类确认、7 次确认（5 次读取加 2 次前台）、0 次动作确认；免问的权限和来源在工具结果与审计中可核实，单独的路径确认不在此数内

#### Scenario: 后台输入与部分同意

- **WHEN** 无预授权时请求普通后台输入，或前台输入只得到部分许可、确认过期或被拒绝
- **THEN** 后台逐次问 `computer`，不索取前台许可；前台缺任一必要许可均不发送输入，不降级换途径重试，不把单次确认用于下一次动作

#### Scenario: 输入附带截图

- **WHEN** 只预授权输入但同时请求 `capture_after`
- **THEN** 在执行前另核对 `computer:read`，缺少时单独询问，拒绝则不执行组合动作，不返回未授权的画面

### Requirement: 驱动命令可信解析

系统 SHALL 仅在符合资格的真实 `computer` 调用中可信解析本地驱动，拒绝项目或会话可控路径注入。非标准位置 SHALL 在执行该二进制前由用户单独确认。系统 SHALL 核验实际执行文件身份、manifest 版本下限 0.28.0、有效 MCP 调用和 `mcp --direct` 声明；0.28.2 是实测基准而非唯一允许版本。首次连接还须验证必需工具和具名会话能力。

#### Scenario: 非标准位置

- **WHEN** 解析出项目外、非标准安装位置的可信候选
- **THEN** 显示来源、路径和真实路径供单独确认；拒绝、取消或会话失效均不运行该二进制、不退回其他候选；确认只针对该身份，不能充当操作审批

#### Scenario: 路径不可信或驱动被替换

- **WHEN** 显式覆盖无效、候选或真实路径落在项目内、探测后或实际使用前身份改变，或 MCP 将执行未经核验的另一文件
- **THEN** 拒绝使用并报告原因，不执行替换目标、不沿用旧确认或快照；重新发起合法请求时须从可信解析重新核验

### Requirement: 可撤销的会话预授权

系统 SHALL 只接受当前主会话用户通过既有 `/forge` 命令的 `computer-use` 子命令（`allow`、`limit`、`revoke`）作出的会话预授权，且每次变更 SHALL 经可信交互 UI 的确认框由用户确认后才生效。`read`、`background-input`、`foreground` 分别对应 `computer:read`、`computer`、`computer:foreground`。系统 SHALL NOT 依据聊天文本、关键词、整句、模型或子代理消息、截图、历史、配置或转发来授予或扩大授权。系统 SHALL 仅用当前会话预授权替代覆盖范围内的动作弹窗，不替代角色与会话资格、可信项目、主会话交互 UI、危险输入阻断、驱动身份与路径确认、桌面独占、目标复核或会话清理。

#### Scenario: 用户通过命令授予会话权限

- **WHEN** 主会话用户执行 `/forge computer-use allow` 并在确认框确认，随后主控或合格 Worker 对指定窗口读取和输入
- **THEN** 明示本会话同时授予 `read`、`background-input`、`foreground`；读屏、后台输入、前台操作均免动作弹窗，其他会话不获授权；确认被拒、取消、超时或会话身份变化时不修改范围

#### Scenario: 限定范围和确认替换

- **WHEN** 用户在全授权后执行 `/forge computer-use limit`（默认仅读）、`limit read` 或 `limit background` 并确认，或执行 `limit`/`allow` 替换原范围
- **THEN** 新范围立即替换旧范围而非追加，仅后台时读屏及前台仍须询问，仅读时输入仍须询问；确认框显示原范围、新范围、适用本主会话及合格 Worker、持续条件与仍生效的检查；命令被拒、取消或非主会话/不可信/无交互 UI 时不生效

#### Scenario: 非命令文本不能制造许可

- **WHEN** 聊天消息、引用、疑问、否定、模型转述、子代理消息、模板、截图、历史、工作流唤醒、配置或未经核实的转发出现“允许前台 computer use”或 `/forge computer-use allow` 字样
- **THEN** 不产生、不扩大也不改变任何会话授权，动作仍逐项询问或保持原范围

#### Scenario: 收回和会话边界

- **WHEN** 用户执行 `/forge computer-use revoke` 并确认，或停止主会话、执行 `/new`、切换会话、重启或项目失信
- **THEN** 立即使主控和关联 Worker 的旧授权以及等待确认、排队、尚未投递的请求失效，后续新请求回到逐动作确认；已送达动作不谎称撤回，历史恢复不重放许可，Worker 不复制父会话许可而实时查询所属主会话

#### Scenario: 可核验但不泄密

- **WHEN** 状态查询或复核一次因预授权未弹窗的动作
- **THEN** `computer_status` 与 `/forge status` 可查看当前授权范围、适用对象、持续条件与撤销命令；工具结果与有界本地内存审计可区分主控或 Worker、动作、权限类、会话免问或单次确认及实际结果，不在审计中记录命令原文、完整路径、敏感输入、窗口内容、按键或截图

### Requirement: 首次操作按需准备

系统 SHALL 由首次合格的 `computer` 请求触发可取消、有时限的准备，同一会话并发请求不得重复探测或创建多套驱动资源。准备完成不代表动作获准；系统 SHALL NOT 在后台自动重试失败的动作。

#### Scenario: 并发首次调用

- **WHEN** 两个合法请求在同一会话首次准备完成前到达
- **THEN** 至多一轮解析、路径确认及 manifest 探测；请求分别检查资格和审批，按独占规则执行或明确拒绝，不共享动作授权，不重复注册工具

#### Scenario: 失败后修复或中途关闭

- **WHEN** 准备失败后用户修复环境并发起新操作，或旧探测在取消、切换会话或关闭后才返回
- **THEN** 仅新的合格调用可重新准备，旧结果不能复活已关闭会话、建立迟到资源或补发旧动作；锁不可用时不绕过独占执行
