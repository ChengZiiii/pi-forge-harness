## Context
继承 ignore 不等于访问受限；Pi 管理目录未必在 PATH。

## Goals / Non-Goals
恢复原生搜索，不改授权、链接处理或 JS 兜底。

## Decisions
目录 grep 在目标目录启动 rg，允许父级规则，不再因继承规则拒绝原生搜索。用 Pi 的 getAgentDir() 定位 bin/rg 或 bin/rg.exe，不自行下载。

## Risks / Trade-offs
父级规则采用 rg 的原生发现范围，可能包含项目上层规则；不扩大正文搜索目标。
