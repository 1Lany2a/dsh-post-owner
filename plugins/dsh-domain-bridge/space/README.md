# 岗位台与体系总览

| 文件 | 用途 | 来源 |
| --- | --- | --- |
| [desk.html](desk.html) | 岗位台，读取详情并按授权保存指定章节 | 随 `dsh-post-owner` 安装包交付 |
| [hub.html](hub.html) | 体系总览、岗位状态及收件概况 | 从隔离实例的 `space` 资产目录部署 |
| [topology.html](topology.html)、[network.html](network.html)、[v9-tokens.css](v9-tokens.css) | 拓扑、文件视图及页面样式 | 随外置总览资产部署 |

总览点击岗位操作时，将动作、岗位 ID 和画面上的版本交给 DSH 宿主客户端。快捷菜单进入同一个操作窗口。独立浏览总览可查看概况，在 DSH 侧栏打开可使用岗位操作。

拓扑和文件视图使用部署目录中的 `space.data.js` 和 `space.json`。这两份数据由体系侧生成，资产目录与状态目录按各隔离实例分别核对。解析次序及缺页提示由 [hub 路由](../lib/adapters/dsh/hub.js) 实现。

当前以 9916 为新版总览验收基线。外置资产与安装包各自确认加载来源。 [隔离环境与操作验证](../../../docs/architecture-review/CODEX-DSH-FRONTEND-HANDOFF.md)
