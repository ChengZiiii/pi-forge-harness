## 1. 复现并定位

- [x] 1.1 在现有 compaction-rounds 离线驱动中先用隔离 Pi 对照无文件、仅选 percent、显式 88 和 reserve。用 256Ki 窗口下两阈值之间的用量区分触发者，记录实际压缩事件、摘要次数与文件有无变化。
- [x] 1.2 将设计中已复现的 22 项做成一组表驱动回归：冷启动、可信项目覆盖、撤销信任、删除覆盖、仅部分全局值、再次加载。通过真实加载入口和消费者比较，另保留空补丁不改其他字段的测试。
- [x] 1.3 复现调度环境禁用下保存开启却落盘 false，核对全局与项目相反配置时声明和执行；对照角色 max_turns 缺键与 0、压缩缓存空配置与显式值，记录有意继承或确切偏差。

修前证据（分路交接）：

- 1.1 `node tests/offline/compaction-rounds.mjs --probe`：隔离 Pi 256Ki、用量 235000，上述四态自动提交与摘要调用均为 0/1/1/0；两次事件均为 manual、未中止；含手动补压摘要调用 2/1/1/1，文件均未改变。
- 1.2 `node node_modules/vitest/vitest.mjs run test/settings-reload.test.ts --retry=0` 退出 1，两项失败：冷启路径取进程目录，撤信、删除与部分全局加载后 22 项残留；空补丁误关 computerUse。
- 1.3 `node tests/offline/effective-settings-rpc.mjs` 退出 1，项目关闭仍声明 schedule、执行拒绝；隔离 dist 反向探针未声明却能调度，环境禁用时保存开启落盘 false。缺省角色按 1+1 执行两轮，显式 0 完成三轮，保留差异。1.1 的空对象沿用 Pi 两次摘要调用，reuseCache 显式 true/false 均一次 Forge 调用、前缀 4/0，保留继承。

## 2. 修复有效值

- [x] 2.1 复用现有策略解析供菜单、主会话和 Worker 使用；覆盖空配置、部分配置、旧预留量、显式选择、清除及非法值，更新 README 的默认与继承说明。
  - 2026-12-26 集中验证：`test/compaction-settings.test.ts`、`tests/offline/compaction-rounds.mjs:65–100,212–241` 覆盖缺省 88%、显式与旧预留、异常回退和清除；菜单、主会话和 Worker 共用解析。见 README.md:135–137。
- [x] 2.2 拆分触发和摘要的空配置判断；核对无关扩展与真正摘要冲突，保留 Pi 开关、手动与溢出恢复、既有去重和用户指定摘要。
  - 2026-12-26 集中验证：`compaction-rounds.mjs:65–126` 核对旁观扩展、声明摘要所有者后让出、空配置 Pi 两次摘要调用及显式缓存一次 Forge 调用；独立模型命中 secondary。`src/forge/compaction-controller.ts:60` 仅拦截 threshold，保留 overflow 分支；本轮未单跑 `--races` 实测溢出重试。未声明的摘要扩展无法可靠识别。
- [x] 2.3 修复 22 项共用的完整加载路径，复用原默认来源；验证合法 0/false、两个会话限额部分清除、调试关闭与路径、显示联动、编排恢复、已有派发预算和队列无误启动。
  - 2026-12-26 集中验证：`test/settings-reload.test.ts:54–185` 比较 22 项、空补丁、零值和单边限额；仅重载项目覆盖，已排队保留旧预算，新派发取 12/5/0。真实切换与显示见 3.2。
- [x] 2.4 修复调度偏好与有效值混用，核对菜单提示、窄写、环境禁用与解除后的实际行为。仅对 1.3 其他已证实差异做对应最小修复。
  - 2026-12-26 集中验证：`effective-settings-rpc.mjs:207–251`：项目关闭及环境禁用均不声明、不执行；保存开启偏好只改目标键，解除后声明恢复、生成实际任务。

## 3. 集中验证

- [x] 3.1 定向测试四档窗口、等于与越过临界、显式覆盖和重载；执行 typecheck、build，并按 docs/testing.md 合并相关回归。
  - 2026-12-26 集中验证：`npm run typecheck`、`npm run build` 均退出 0；合并 Vitest（compaction、settings、scheduling、上下文及相关消费者）24 文件，539 通过、1 跳过，非全量。四档窗口 32/128/256/1024 Ki 按临界 −1、等于、+1 分别断言。
- [x] 3.2 在隔离真实 Pi 上复用 compaction-rounds、compaction-rpc 与设置驱动：主会话及不同窗口 Worker 分别验证早于和晚于宿主阈值、一次压缩、压缩后可继续、关闭与手动、扩展共存；覆盖同进程会话重载或项目切换，核实调试路径、后续派发模式与预算、调度受限及解除、代表性显示项和无隐式落盘。22 项全表在加载层验证，不重复启动 22 次宿主。用本地脚本模型，记录结果并严格校验 OpenSpec。
  - 2026-12-26 集中验证：`node tests/offline/compaction-rounds.mjs`、`node tests/offline/compaction-rpc.mjs`、`node tests/offline/effective-settings-rpc.mjs` 均退出 0。隔离 Pi/SDK 1.10.0、本地 dist 与脚本模型；主会话及并发 32/256 Ki Worker 覆盖迟于/早于宿主、一次提交、继续、关闭后手动。RPC 12 例取消/失败提交 0，其余 1；同 PID 新会话恢复 single、预算和显示，旧调试目录停止写入，重启捕获取当前路径，无隐式补写。设置驱动仅回环 4 次，无真实模型。`openspec validate --all --strict` 13 通过、0 失败。
