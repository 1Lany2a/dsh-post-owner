# 后端架构设计与实施索引

更新于 2026-11-18。1.0.0 隔离联合候选已签收，V34 完成计划内后端补测。生产切换和正式发布各自验收。

## 固定入口

- [当前前端与 Codex 协作交接](CODEX-DSH-FRONTEND-HANDOFF.md)记录 9916 实验、资产来源和待验工作。
- [任务地图](task-map.html)：B0—B7 的当前状态、依赖、下一步与关闭条件。状态以此地图为准。
- [完整设计回顾](ARCHITECTURE-REVIEW.md)：原有骨架、三项优先改动、B0—B7 决策、示例链路和剩余验证。
- [岗位体系架构图](architecture-diagram.html)：原型与本轮设计对照、整体关系和 B1—B7 分块图。
- [实现架构图](implementation-architecture.html) 可从模块和连线查看 1.0.0 对应的实现、测试与证据文件。
- [B7 后端实施与综合验收](EXECUTION-CHECKLIST.md)：DSH 实施顺序、兼容、前端接口契约、验收与回退条件。
- [设计原则](DESIGN-PRINCIPLES.md)：持续责任、上下文、投递、自主性及最小可行的共同检查依据。
- [B1 上下文装配与岗位自主性](B1-context-assembly.md)：第一版设计完成，采用普通工作文件与交接约定，体系接口校验当前权限。
- [B2 任职、退出与权限](B2-incumbency-and-exit.md)：第一版设计完成，采用本机协作边界，含主岗恢复与退出迁移契约。
- [B3 任务分派与自主执行](B3-task-delivery-and-execution.md)：第一版设计完成，明确接手后写入岗位、职责内自主推进，以及交付和验收的区别。
- [B4 交接、恢复与在途工作](B4-handoff-and-recovery.md)：第一版设计完成。复用当前任职查询，记录交接接线缺陷和在途核查的验收边界。
- [B5 会话运行、上下文交付与投递](B5-session-runtime-and-delivery.md)：第一版设计完成，记录隔离实跑结论和实施验收场景。
- [B5 定点核实清单](B5-verification-checklist.md)：保留宿主取证方法，供实施验收复用。
- [B6 项目与材料归属](B6-project-and-material-ownership.md)：第一版设计完成，含旧项目纳管、骨架目录与模板、程序和模型分工。

正式设计材料长期保存在本目录。B1—B6 第一版设计完成，B7 已补入目标部署、活跃旧入口和验收样本。兼容切换、端到端和回退仍按清单验收。DSH 原始调查报告留在原位置，通过链接引用。

## 文档规则

每项设计使用固定编号与文件名，包含：状态、现状证据、确定规则、待决问题、最小改动、兼容影响、验收方式、相关任务及变更记录。关闭前不得把建议写成既定事实。

已完成设计保留原文件，将状态改为“设计完成”，注明日期和决定依据。实现与验收另记状态，不因设计完成而标为已上线。后续推翻决策时在原文明确替代关系并记录原因。

`EXECUTION-CHECKLIST.md` 按依赖顺序列出 DSH 可实施的改动、接口落点、旧数据兼容、测试、回退与完成证据。任务地图跟踪进度，实施细节以专题设计和清单为准。

## 分工与更新

- 架构师：收敛设计、记录取舍、维护本目录、制定验收标准并评审结果。
- DSH：补事实、确认具体落点、实现、提交测试和真实宿主证据。
- 用户：决定重大业务规则及不可兼得的取舍。

每次收到有效证据或形成决定后，在同一任务文档和地图中更新相关内容。地图不联网、不监控 DSH，不以时间经过自动推进状态。跨会话继续时先读取此索引、设计原则、地图和当前任务文档。

## 范围

以现有系统为基础进行最小必要调整；后端整体设计先收敛，再推进实现与前端重构。不接入 Mnemon，不建设通用上下文框架、自动岗位匹配或自编排组织。

## 证据入口

- [体系设计与现状](../../../../dsh/Generated/2026-11-13/system-abstraction/SYSTEM-ABSTRACTION.md)
- [原调查更正记录](../../../../dsh/Generated/2026-11-13/system-abstraction/CORRECTIONS.md)
- [链路调查](../../../../dsh/Generated/2026-11-13/chain-audit/CHAIN-VERIFICATION.md)
- [上下文装配调查](../../../../dsh/Generated/2026-11-14/context-assembly/CONTEXT-ASSEMBLY.md)
- [B1 三项定点补充](../../../../dsh/Generated/2026-11-14/context-assembly/B1-POINTS.md)
- [B2 人工恢复与迁移核实](../../../../dsh/Generated/2026-11-14/context-assembly/B2-POINTS.md)
- [B2 人工恢复入口定点核实](../../../../dsh/Generated/2026-11-14/context-assembly/B2-RECOVERY-ENTRY.md)
- [B4 隔离宿主实跑](../../../../dsh/Generated/2026-11-14/b4-live/B4-LIVE.md)
- [B5 离线唤醒与未读注入实跑](../../../../dsh/Generated/2026-11-15/b5-live/B5-LIVE.md)
- [B5 普通消息积压对照](../../../../dsh/Generated/2026-11-15/b5-live/B5-BACKLOG.md)
- [B6 工作区与初始化依赖核实](../../../../dsh/Generated/2026-11-15/b6/B6-POINTS.md)
- [B7 目标部署、旧入口与验收样本](../../../../dsh/Generated/2026-11-15/b7-target-check/B7-TARGET-CHECK.md)

这些链接依赖当前本机目录。仓库与隔离测试基线为 `57b694a`。生产组合和实际加载取证见 B7 报告，各报告中的桩实验按各自覆盖范围解读。
