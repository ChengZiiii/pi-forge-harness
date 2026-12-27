## ADDED Requirements

### Requirement: 五类工作流状态入口命名和导航一致
系统 SHALL 让裸 /plan 和 /goal 与各自分类打开相同状态页，并用一致的双语状态名称标识五类入口。

#### Scenario: 分类与裸命令
- **WHEN** 中英文环境分别从裸命令和 /agents 工作流分类打开空态及已有对象
- **THEN** 同类型展示相同状态与返回方式，Dynamic 显示为 Dynamic 状态或 Dynamic status；空态只给不可选示例、不放创建行，不预填、不截获输入，原三类面板仍可用

#### Scenario: 显式诊断保留
- **WHEN** 使用 /plan entry、/plan list、/goal list 或 /goal dashboard，或宿主无交互界面
- **THEN** 旧诊断仍可直接调用；无 UI 的裸命令给可用文本或明确指引，不挂起或自动起草
