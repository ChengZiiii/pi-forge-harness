## Why

执行结果散落在事件、文件和聊天里，后续会话难以判断哪些已验证。需要一份可复用的交付报告，而非多份摘要。

## What Changes

- 把运行事实、成果路径、检查证据、缺口和下一步整理为单份 Markdown，支持部分完成、修订接续和重新打开。
- 使用约定的报告位置；默认位置与项目工作流文件关联。简单问答不额外写文件。

## Capabilities

### New Capabilities

- `workflow-markdown-delivery`: 单份交付报告的生成、更新与查看。

### Modified Capabilities

无。

## Impact

复用现有账本、产物引用和工作流命令；TUI、RPC 只需引用这份文件。报告不能替代原检查。

## Depends on

依赖 persist-project-workflow-files 的稳定标识与路径策略，先合入并归档该项。与终端详情并行开发，报告存在时才展示链接。
