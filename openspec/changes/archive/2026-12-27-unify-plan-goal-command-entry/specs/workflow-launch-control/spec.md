## ADDED Requirements

### Requirement: Plan 与 Goal 的起草意图和原动作分流
系统 SHALL 支持在原生聊天框直接输入 /plan 或 /goal 加需求起草，保留旧动作的优先级、参数、确认和错误语义。

#### Scenario: 只起草
- **WHEN** 分别提交多行 /plan <需求>、/goal <需求> 和 /goal new <需求>
- **THEN** 将完整正文仅交给本次原会话起草，不切换模式、不授权、不派发或自动续跑；所需信息缺少时明确缺项，不把聊天文字当成已保存草稿

#### Scenario: 旧动作冲突
- **WHEN** 输入 /plan new、/plan new demo、/plan approve-run、/goal attach 或已损坏的结构化参数
- **THEN** 保留原模式确认或既有用法诊断，缺参及损坏输入不转为模型请求；/plan draft new demo 和 /goal draft attach demo 可明确按原文起草

#### Scenario: 取消和禁用
- **WHEN** 起草正文为空、工具不可用、会话切换或用户取消提交
- **THEN** 提示用法或限制，不恢复禁用能力、不向其他会话提交、不消费下一条普通消息，三类既有开关不变

### Requirement: Plan 与 Goal 参数补全只编辑
系统 SHALL 在宿主支持时提供两类实际可用动作的参数补全；补全不能替代提交或改变命令含义。

#### Scenario: 选择与手输等价
- **WHEN** 输入部分动作名，选择补全、继续输入或撤回，并对照不支持补全的客户端
- **THEN** 选择本身不执行、不弹审批、不改后续正文，提交后与同文手输等价；显式动作在无补全环境仍可用
