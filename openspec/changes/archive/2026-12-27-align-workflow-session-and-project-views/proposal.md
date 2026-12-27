## Why

同一项目有很多会话时，项目里的旧目标容易被误认为当前正在监督的任务。0.9.1 的旧列表还可能把未批准、暂停和已完成的对象归错类。

## What Changes

- 五类状态优先显示本会话，项目资料另列可读定义、来源和最后记录，保留已有状态面板。
- 分开表示执行、监督和待处理事项；已终结执行不提供失效操作。
- 同版不同内容不隐藏；大量模板按刷新批次读取，一个损坏文件不拖垮列表。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `workflow-terminal-inspector`: 会话状态、项目资料、状态计数及大列表导航。

## Impact

分类页、项目浏览、Dashboard 与 Widget 的共享状态投影。没有全局运行中心，不改变会话控制权。

## Depends on

preserve-workflow-file-identity、fix-workflow-progress-and-settlement：先落实来源和控制事实，再联调与归档本项。
