## Context

workflows/commands.ts:941–992 已有 fill、answer、revise、continue 路径，但模型常用的 dynamic_prepare/status/template 不覆盖实际提交。dynamic/entry.ts 已按等待类型返回下一动作。

## Goals / Non-Goals

原主代理能够处理授权内技术工作，用户不必手输 JSON。不是开放新顶层启动权，不把用户选择冒充为数据答复，不强制 Goal、专属编排角色或新一轮批准。

## Decisions

1. 保留三个原工具和所有斜杠。新增一个精简的 dynamic_respond，以 action=answer|fill|continue 和 runId 定位；前两者带请求 ID、类型化值或片段，后者带已有修订预览返回的摘要与同一候选。沿用 dynamic_prepare(predecessor) 生成差异，不重复实现校验。优先复用宿主允许的原生发现与主会话工具约束，不能间接调用的能力不为分组而降级。
2. 状态返回当前版本、待办来源、必需引用、答复类型、可用范围、余额和下一动作，不附整段历史。普通 Worker 阻塞提问复用原问答通道，不用 Dynamic 的 ask 或普通消息替代。已有可信用户决定仍走原用户入口；若只有技术判断则不弹二次确认。
3. 原生 followUp 仅按已有资格投递，忙时保留待办；原子消费以运行、修订、请求和尝试识别。错过回执后从持久状态查结果，重送返回已处理。无新事实不重复唤醒。接续保持前后继关系，复用通过且输入仍一致的步骤。

## Risks / Trade-offs

旧请求误投 → 按原会话和具体请求匹配；多条同时存在不猜最新一条。工具描述挤占首轮 → 静态短描述，案例放原生 Skill，测量实际增量。

## Migration Plan

复用已有记录；旧状态缺少必要引用时指出缺项并保留原命令通路。撤下新入口不破坏既有运行。
