# 设计与验收索引

适用：dsh-post-owner 1.0.0（r2.1 候选，2026-11-26）
面向：维护者、评审者
核对：2026-11-26 p1

这里是设计材料的**入口**，不再堆放过程文档。过程文档已按"是否仍然有效"分到两边。

## 当前有效

| 材料 | 说明 |
| --- | --- |
| [DESIGN-PRINCIPLES.md](DESIGN-PRINCIPLES.md) | 设计原则 P1–P8：持续责任、分层上下文、投递、自主性、程序管事实、最小可行 |
| [../1.0/README.md](../1.0/README.md) | **主文档**：体系模型、架构分层、数据落地、核心功能如何实现 |
| [../1.0/TEST-INVENTORY.md](../1.0/TEST-INVENTORY.md) | 测试清单：66 套件 / 3126 用例的分布与用途 |
| [implementation-architecture.html](implementation-architecture.html) | 实现架构图：模块与连线可追到实际入口（2026-11-18 快照） |
| [architecture-diagram.html](architecture-diagram.html) | 体系架构图：原型与本轮设计对照、B1–B7 分块 |
| [task-map.html](task-map.html) | 任务地图（2026-11-19 快照）。**状态已过时，只作脉络参考**，不要当当前进度 |

## 已归档：1.0 之前的设计

17 份阶段设计已移到 [../archive/2026-11/](../archive/2026-11/)，含 B1–B6、ARCHITECTURE-REVIEW、
EXECUTION-CHECKLIST、DSH-BACKEND-*、DSH-FRONTEND-DESK-*、PROJECT-MAIN-POST-CHANGE-PROPOSAL、
CODEX-DSH-FRONTEND-HANDOFF。

**为什么要移**：那些文档通篇是 1.0 之前的命令名（`/register` `/transfer` `/release` `/retire`
`/spawn` `/initialize`…），照它做会拿到 404。它们的价值是"当时为什么这么决定"，不是"现在怎么做"。
归档入口有完整清单和阅读须知：[../archive/2026-11/README.md](../archive/2026-11/README.md)

## 证据入口（本机路径，仓库内不可达）

下面是这轮设计的取证材料，**都在仓库外**，克隆出来的仓库里没有这些文件。列出来是为了在本机上找得到：

| 主题 | 路径 |
| --- | --- |
| 体系设计与现状 | `D:\dsh\Generated\2026-11-13\system-abstraction\SYSTEM-ABSTRACTION.md` |
| 原调查更正 | `D:\dsh\Generated\2026-11-13\system-abstraction\CORRECTIONS.md` |
| 链路调查 | `D:\dsh\Generated\2026-11-13\chain-audit\CHAIN-VERIFICATION.md` |
| 上下文装配调查 | `D:\dsh\Generated\2026-11-14\context-assembly\CONTEXT-ASSEMBLY.md` |
| B1 定点补充 | `D:\dsh\Generated\2026-11-14\context-assembly\B1-POINTS.md` |
| B2 人工恢复核实 | `D:\dsh\Generated\2026-11-14\context-assembly\B2-POINTS.md` |
| B4 隔离宿主实跑 | `D:\dsh\Generated\2026-11-14\b4-live\B4-LIVE.md` |
| B5 离线唤醒实跑 | `D:\dsh\Generated\2026-11-15\b5-live\B5-LIVE.md` |
| B5 消息积压对照 | `D:\dsh\Generated\2026-11-15\b5-live\B5-BACKLOG.md` |
| B6 工作区与初始化核实 | `D:\dsh\Generated\2026-11-15\b6\B6-POINTS.md` |
| B7 目标部署核实 | `D:\dsh\Generated\2026-11-15\b7-target-check\B7-TARGET-CHECK.md` |
| r2.1 候选验收 | `D:\CodexData\Generated\2026-11-26-dsh-demo-resumed\qa-r2.1.md` |
| DEF-4 定论 | `D:\CodexData\Generated\2026-11-26-dsh-demo-resumed\qa-def4.md` |

## 文档规则

1. 每份文档前 3 行写明 **适用版本 / 面向谁 / 最后核对日期**；缺这三行的不算有效文档。
2. 只写当下成立的事。过去的决定写进 `../archive/`，正文里用一句话指向它。
3. 不写"未来会更好"。做不到就写进限制。
4. 路径写相对路径；确实在仓库外的，写成文字并说明"仓库内不可达"。
