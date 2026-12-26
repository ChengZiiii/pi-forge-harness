## ADDED Requirements

### Requirement: 普通子目录原生搜索与宿主 rg 发现
自动搜索 SHALL 依次查找显式路径、当前 Pi 管理目录和 PATH 中的 rg；普通已授权子目录 SHALL NOT 仅因继承忽略规则而回退 JS。

#### Scenario: 子目录继承项目规则
- **WHEN** rg 可用且项目根有适用于搜索子目录的忽略规则
- **THEN** 原生 rg 搜索该子目录并应用继承规则

#### Scenario: 仅 Pi 提供 rg
- **WHEN** 未指定路径且 PATH 无 rg，但当前 Pi 已安装 rg
- **THEN** Forge 使用 Pi 管理的 rg
