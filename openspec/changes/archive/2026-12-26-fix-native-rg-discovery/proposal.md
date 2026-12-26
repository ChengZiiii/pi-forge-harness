## Why
0.7.0 在有父级忽略规则的普通子目录搜索时退回 JS，实际项目 30 秒超时；Pi 已安装的 rg 也可能不在 PATH。

## What Changes
- 普通子目录由 rg 原生处理父级忽略规则。
- 显式路径之后、PATH 之前查找 Pi 管理的 rg。

## Capabilities
### New Capabilities
无。

### Modified Capabilities
- `pi-execution`: 明确原生搜索适用范围及 rg 发现顺序。

## Impact
仅 Forge 搜索；不新增下载器、依赖或测试。

## Depends on
无。
