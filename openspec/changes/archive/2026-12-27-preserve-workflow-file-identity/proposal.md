## Why

同一 Goal 批准前后可能换文件；项目执行引用只凭目标名，可能把另一份方案的进度写入旧文件。用户也无法仅凭最后一次成功判断多份模板产物是否都已保存。

## What Changes

- 区分稳定的项目档案、定义版本、原会话执行；仅更新确切匹配的进度与引用。
- 同名重建保留独立文件和历史，旧记录有歧义不猜测合并。
- 按产物报告模板及关联文件的保存结果，明确局部重试范围。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `project-workflow-files`: 稳定身份、精确关联、独立文件保护和逐项回执。

## Impact

账本、项目文件索引、启动来源、定义移除和模板保存；兼容已有项目，不做批量迁移或清理。

## Depends on

无。为 align-workflow-session-and-project-views 提供可核实的资料来源。
