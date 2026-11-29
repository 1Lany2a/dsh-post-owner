# DSH 岗位体系

![DSH 岗位体系](docs/img/banner.webp)

适用：dsh-post-owner 1.0.1（2026-11-29）
面向：在 DSH 里安排、接手、交接工作的人
核对：2026-11-26 p1

**一句话：岗位保存持续的职责和工作记录，会话负责执行。** 换窗口、换模型、换人，岗位还在；下一任照着同一份记录继续。

## 它解决什么

- **换个会话，工作就断档。** 聊天记录混着背景、临时讨论和正式承诺。岗位把"要做什么、做到哪、产物在哪、谁来验收"放在固定位置。
- **多项目并行，责任和权限靠猜。** 岗位账本统一回答当前负责人是谁；写操作按岗位和项目范围判权，不看调用方自称。
- **材料分散，同一目标出现多个版本。** 项目共同目标只有一份 `PROJECT.md`，每个岗位的承诺与验收只有一份工作记录。

## 1.0.0 r2.1 验收基线

| 项 | 值 |
| --- | --- |
| 版本 | `dsh-post-owner` 1.0.0（**r2.1 候选**，未正式发布） |
| 回归 | 66 套件 / 3139 用例（视环境 0–2 SKIP，缺真实文件时如实跳过、不假装通过） |
| 发布门禁 | `clean-gate` 扫描 69 个发布面文件，零命中 |
| 候选包 | `838E4BBB…`（514,863 B，70 条归档，无 test/state） |
| 交付形态 | 插件包 + 6 件配套页面资产（单装包显示"待部署"提示页是设计） |
| 还没做 | 日常桌面部署、真实模型回合、正式发布与生产回退 |

> ⚠️ **2026-11-26 核对时的日常 DSH 桌面仍使用旧包**：profile 里 `dsh-post-owner` 指向 2026-11-25 的旧 tgz，
> 不含任职标题功能。要验最新行为，请用候选包在独立 profile 里装。

## 一分钟上手

```text
/status          # 我在岗吗
/claim 项目:岗位  # 接手一个空岗
/context         # 读职责、项目目标、我的长期目标与短期任务
```

带空格的参数要加引号：`/duty 项目:岗 --note "负责回归验证 与 发布材料"`。

## 三层

| 层 | `layer` | 岗位键 | 管什么 |
| --- | --- | --- | --- |
| 体系 | `system` | `<名>:system` | 管它下面所有项目与岗位 |
| 项目 | `project` | `<项目>:main` | 管本项目内所有岗位 |
| 岗位 | `domain` | `<项目>:pN` | 只能管它自己 |

体系卡与项目卡平级；岗位按 `layer` 归卡。**一个会话最多占一个未终结岗位。**

## 从这里进

| 我要 | 去读 |
| --- | --- |
| 日常使用：接手、派活、换任、退出 | [用户指南](docs/USER-GUIDE.md) |
| 安装、接口、权限、复验 | [开发者指南](docs/DEVELOPER-GUIDE.md) |
| 命令、工具、错误码、架构债（维护者参考） | [插件 README](plugins/dsh-domain-bridge/README.md) |
| 体系模型与架构分层 | [1.0 架构与验收基线](docs/1.0/README.md) |
| 设计原则与设计索引 | [docs/architecture-review](docs/architecture-review/README.md) |
| 测试覆盖 | [测试清单](docs/1.0/TEST-INVENTORY.md) |
| 1.0 之前的设计（历史） | [归档 2026-11](docs/archive/2026-11/README.md) |

## 代码在哪

| 部分 | 位置 |
| --- | --- |
| 岗位内核（宿主无关） | `plugins/dsh-domain-bridge/lib/core/` |
| DSH 适配（命令 / 工具 / 路由 / 投递） | `plugins/dsh-domain-bridge/lib/adapters/dsh/` |
| 页面（总览 / 拓扑 / 文件图 / 岗位台） | `plugins/dsh-domain-bridge/space/` |
| 本机维护 CLI | `plugins/dsh-domain-bridge/bin/post-owner.mjs` |
| 运行期数据（账本、项目材料） | 状态目录，默认 `~/.dsh/dsh-domain-bridge/state/`，**不在仓库里** |

命令面 10 条：`/desk` `/status` `/context` `/project` `/post` `/claim` `/duty` `/handoff` `/exit` `/terminate`。

## 开发

```powershell
Set-Location plugins/dsh-domain-bridge
npm test           # 源码回归
npm run clean-gate # 发布面门禁
```

[`docs/archive/0.8/framework/`](docs/archive/0.8/framework/) 是体系 0.8 时代的框架模板（角色模板、协作规范），**不是 1.0 的运行时**，
只作为历史资产保留；0.8 的说明与变更史见 [旧版资料](docs/legacy/)。

安全边界见 [SECURITY.md](SECURITY.md)，许可为 [MIT](LICENSE)。
