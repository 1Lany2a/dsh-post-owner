# 已归档：2026-11 阶段设计（1.0 之前）

适用：留档，不适用于 1.0.0
面向：想知道"当时为什么这么决定"的人
归档：2026-11-26 p1

这个目录存放 **1.0.0 之前的阶段设计与验收记录**。它们记录了当时的现状证据、取舍和验收口径，
对复盘有价值；但其中的**命令名、字段名、权限口径已经被 1.0 取代**。

## 读之前必须知道三条

1. **命令名一律过时**：`/register` `/release` `/retire` `/deretire` `/transfer` `/unpost` `/spawn` `/newpost` `/initialize` `/menu` 在 1.0 都不再注册，照做会拿到 404。现在只有 10 条命令：`/desk` `/status` `/context` `/project` `/post` `/claim` `/duty` `/handoff` `/exit` `/terminate`。
2. **`/hub/manage` 的目标会话字段是 `targetSessionId`**，`toSessionId` 只属原语层。2026-11-26 有一轮误判（DEF-4）就是把这个字段名搞混造成的，见 `../../CodexData/.../qa-def4.md`（本机路径）。
3. **权限口径以 `lib/core/authority.js` 为准**：按动作判定，不看调用方自称。

## 当前应该在读什么

| 想知道 | 去读 |
| --- | --- |
| 体系模型、架构分层、数据落地 | [docs/1.0/README.md](../../1.0/README.md) |
| 设计原则 P1–P8 | [DESIGN-PRINCIPLES.md](../../architecture-review/DESIGN-PRINCIPLES.md) |
| 测试覆盖 | [docs/1.0/TEST-INVENTORY.md](../../1.0/TEST-INVENTORY.md) |
| 安装、命令、排障 | [插件 README](../../../plugins/dsh-domain-bridge/README.md) |
| 怎么用 | [用户指南](../../USER-GUIDE.md) |

## 清单

| 文件 | 当时的用途 |
| --- | --- |
| `ARCHITECTURE-REVIEW.md` | 完整设计回顾：原有骨架、三项优先改动、B0–B7 决策 |
| `EXECUTION-CHECKLIST.md` | B7 实施顺序、接口落点、兼容与回退清单 |
| `B1-context-assembly.md` | 上下文装配与岗位自主性 |
| `B2-incumbency-and-exit.md` | 任职、退出与权限（含当时的兼容命令表） |
| `B3-task-delivery-and-execution.md` | 任务分派与自主执行 |
| `B4-handoff-and-recovery.md` | 交接、恢复与在途工作 |
| `B5-session-runtime-and-delivery.md` | 会话运行、上下文交付与投递 |
| `B5-verification-checklist.md` | B5 定点核实清单 |
| `B6-project-and-material-ownership.md` | 项目与材料归属 |
| `B6-verification-checklist.md` | B6 核实清单 |
| `DSH-BACKEND-IMPLEMENTATION.md` | 后端实施记录 |
| `DSH-BACKEND-REVIEW.md` | 后端评审结论 |
| `DSH-BACKEND-SUPPLEMENT-REVIEW.md` | 后端补验 |
| `DSH-FRONTEND-DESK-IMPLEMENTATION.md` | 岗位台实现 |
| `DSH-FRONTEND-DESK-REVIEW.md` | 岗位台验收（V34 复核） |
| `PROJECT-MAIN-POST-CHANGE-PROPOSAL.md` | 项目主岗变更提案 |
| `CODEX-DSH-FRONTEND-HANDOFF.md` | 9916 实验与资产来源交接 |

> 本目录内文档之间的相对链接已按归档后的位置修正过；指向仓库外的 `dsh/Generated/...` 与
> `CodexData/Generated/...` 是本机绝对路径，克隆出来的仓库里不可达，这是事实，不做修饰。
