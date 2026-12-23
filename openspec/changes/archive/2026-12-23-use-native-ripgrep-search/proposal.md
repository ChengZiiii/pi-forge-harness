## Why

用户近万文件项目实测 Forge grep 6137/6942ms 对 rg 244ms，find 3120ms；七个大 JSON 被跳过。合成替代样本通过不能代表真实目录。

## What Changes

- 普通已授权项目默认把路径直接交给 rg 做 grep 和 find；移除宿主预扫、逐文件读取与 stdin 正文输送。
- 普通并发替换不要求事务级身份或零读；明确拒绝、外部授权、受限子范围仍在读前生效。仅 rg 缺失或限制无法表达等具体情况才局部回退并说明原因。
- 取消普通路径固定 8 MiB 漏检，分离输入和输出限制。
- 将真实项目和原生同口径对照纳入硬验收。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `pi-execution`: 修改受控的项目快速搜索、显式范围与覆盖说明。

## Impact

Forge 搜索、结果协议、性能驱动、文档和主子集成；不改用户项目或 rg。

## Depends on

0.7.0 同版：redesign-permission-modes（生效授权策略）；向 support-pi-web-bash 提供等价搜索路径。 依赖由实施和归档时人工核对。
