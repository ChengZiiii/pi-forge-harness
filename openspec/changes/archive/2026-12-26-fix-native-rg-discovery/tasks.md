## 1. 修复原生搜索

- [x] 1.1 让 rg 原生继承父级忽略规则；核对普通子目录不再因此降级。
- [x] 1.2 复用当前 Pi 的 bin；核对显式路径、Pi、PATH 的查找顺序及缺失兜底。

构建产物隔离实测：PATH 为空，仅当前 Pi bin 提供 rg。父级 .gitignore 排除 a/b/skip.txt，仅命中 keep.txt，native=true，read=0，81 ms。
