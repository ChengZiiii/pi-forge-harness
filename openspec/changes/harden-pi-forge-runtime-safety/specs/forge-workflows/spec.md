# forge-workflows 差量

## ADDED Requirements

### Requirement: 调度记账与唤醒去重

调度 tick SHALL 记录授权依据，并对同一结算事件去重唤醒；不得为检查状态而全量加载所有 workflow JSON 文件。

#### Scenario: 迟到结果单次唤醒

- **WHEN** 同一完成事件被多次结算/重放（重试、压缩、排队交错）
- **THEN** 仅产生一次 forge-wake，账本恰有一条消费记录，重复投递不再触发

### Requirement: 账本维护不自动销毁

账本 SHALL 提供 retention dry-run、统计与备份能力；破坏性清理 SHALL 仅在显式配置/命令下执行，默认只报告可清理范围。

#### Scenario: 默认保留

- **WHEN** 运行 retention 评估而不显式确认删除
- **THEN** 仅返回可清理条目统计，账本数据不变；backupTo 产出可校验副本

### Requirement: 命令状态诊断

workflow 命令 SHALL 在输出中携带版本与状态诊断字段，便于区分候选构建与已发布行为。

#### Scenario: 状态查询

- **WHEN** 用户在会话内查询工作流/运行状态
- **THEN** 输出包含版本与状态字段，不声称未经执行验证的完成
