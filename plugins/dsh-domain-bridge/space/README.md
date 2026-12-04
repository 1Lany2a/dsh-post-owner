# 岗位台与体系总览

面向维护和部署 DSH 工作台的人。

| 文件 | 用途 | 来源 |
| --- | --- | --- |
| [desk.html](desk.html) | 岗位台，读取详情并按授权保存指定章节 | 随 `dsh-post-owner` 安装包交付 |
| [hub.html](hub.html) | 体系总览、岗位状态及收件概况 | 随安装包交付，也支持指定资产目录 |
| [topology.html](topology.html)、[network.html](network.html)、[v9-tokens.css](v9-tokens.css) | 拓扑、文件视图及页面样式 | 与总览一并部署 |
| [communication.js](communication.js)、[communication.css](communication.css) | 总览中的消息与事件面板、历史和详情 | 与 `hub.html` 及支持这两条资源路由的插件版本一并部署 |

总览点击岗位操作时，将动作、岗位 ID 和画面上的版本交给 DSH 宿主客户端。快捷菜单进入同一个操作窗口。独立浏览总览可查看概况，在 DSH 侧栏打开可使用岗位操作。

体系拓扑从宿主的 `/state` 读取当前项目、岗位和会话。文件三维图读取部署目录中的 `space.data.js` 和 `space.json`，用 [文件图构建脚本](../scripts/build-space-data.mjs) 的 `--out-dir` 参数将这两份数据生成到资产目录。文件图数据缺失时，页面会显示提示。

手动部署总览时，核对上表中的资源及两份生成的图数据。通信面板在启用同源通信用户网关后读取消息、待确认草稿、事件和活动增量，权限由宿主及服务端校验。选择「整个体系」时，事件侧合并有权读取的项目和体系披露，事件历史按本机日期查询。早期 9916 实例的验证记录见 [交接记录](../../../docs/archive/2026-11/CODEX-DSH-FRONTEND-HANDOFF.md)。

前端的复用入口、主题、交互和验收样例见 [工作台 UI 设计资产](UI-DESIGN.md)。
