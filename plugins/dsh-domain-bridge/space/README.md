# 岗位台与体系总览

适用：dsh-post-owner 1.0.0（r2.1 候选，2026-11-26）
面向：部署页面资产的人
核对：2026-11-26 p1

| 文件 | 用途 | 来源 |
| --- | --- | --- |
| [desk.html](desk.html) | 岗位台，读取详情并按授权保存指定章节 | 随 `dsh-post-owner` 安装包交付 |
| [hub.html](hub.html) | 体系总览、岗位状态及收件概况 | 从隔离实例的 `space` 资产目录部署 |
| [topology.html](topology.html)、[network.html](network.html)、[v9-tokens.css](v9-tokens.css) | 拓扑、文件视图及页面样式 | 随外置总览资产部署 |

总览点击岗位操作时，将动作、岗位 ID 和画面上的版本交给 DSH 宿主客户端。快捷菜单进入同一个操作窗口。独立浏览总览可查看概况，在 DSH 侧栏打开可使用岗位操作。

体系拓扑从宿主的 `/state` 读取当前项目、岗位和会话。文件三维图读取部署目录中的 `space.data.js` 和 `space.json`，用 [文件图构建脚本](../scripts/build-space-data.mjs) 的 `--out-dir` 参数将这两份数据生成到资产目录。文件图数据缺失时，页面会显示提示。

包内只带 `desk.html`。部署总览时，另外核对上表列出的四份页面和样式，以及两份生成的图数据是否已放入实例资产目录。早期 9916 实例的验证记录见 [交接记录](../../../docs/archive/2026-11/CODEX-DSH-FRONTEND-HANDOFF.md)。
