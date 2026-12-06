/**
 * dsh-post-owner — 岗位、在任与通讯的宿主侧入口（1.0）。
 *
 * 模型面（12 个工具，**这就是全部**）：
 *   ① 五原语（`adapters/dsh/tools-v2.js` + `core/primitives.js`，身份只认宿主注入的 `exec.agent.id`）：
 *      post（开一个**空岗**）· claim（认领空岗）· handoff（同一把锁里换人）· release（交出**自己**的岗，
 *      岗位留成空岗）· terminate（终结**空岗**，成墓碑、postId 永不复用）
 *   ② 职责维护：set_duty（改账本 `post.note`；有管理权限的主体才能改，现任只能提建议）
 *   ③ 告示板：board（三态岗位表 + 计数 + 最近事件；只读，任何会话都能看；给 `postId` 读岗位正文）
 *   ④ 通讯：send（按岗位或会话投递；目标离线如实报不可达；**没有 force**）
 *   ⑤ 会话工厂：create_domain_session（建真会话并排开工任务）
 *   ⑥ 模型：list_models / set_model / set_default_model
 *
 * 命令面（9 条宿主斜杠命令，见 `adapters/dsh/commands.js`）：
 *   查看 /status · /context · /project
 *   岗位 /post · /claim · /duty · /handoff · /exit · /terminate
 *
 * 数据面只有一份真值：`<stateDir>/posts.json`（v2 账本）。旧的两本账
 * （`domains.json` 的 owners / registrations 两节、`state/domains/*.json` 的暂停记录）
 * 在 1.0 里**已经没有任何代码写**；后者作为「会话退役记录」保留下来（`core/session-records.js`）。
 *
 * 变更史与设计依据见 CHANGELOG.md；契约见 README.md。
 */

import { VERSION, resolveRuntime, stateRoot } from './core/shared.js'
import path from 'node:path'
import { ensureSystemPost } from './core/primitives.js'
import { warn, registerTool } from './adapters/dsh/tools.js'
import { buildSendTool } from './adapters/dsh/messaging.js'
import { createDshCodexRelay } from './adapters/dsh/codex-relay.js'
import { verifyDesktopThread } from './adapters/codex/desktop.js'
// v1.0（T4）：五条原语的宿主工具面（身份只认 exec.agent.id；没有 force）。
import { buildPostOwnerTools } from './adapters/dsh/tools-v2.js'
import { buildListModelsTool, buildSetModelTool, buildSetDefaultModelTool, buildCreateSessionTool } from './adapters/dsh/session-factory.js'
import { runInitialize } from './adapters/dsh/bootstrap.js'
import { buildCommandDefs, registerCommandDefinitions } from './adapters/dsh/commands.js'
import { registerMenuRoutes } from './adapters/dsh/menu.js'
import { registerHubRoutes } from './adapters/dsh/hub.js'
import { registerDeskRoutes } from './adapters/dsh/desk.js'
import { registerDeskSaveTool } from './adapters/dsh/desk-save.js'
// 2026-11-29（第一阶段）：项目变更记录 / 岗位工作断点的受控写入工具。
import { registerRecordsTools } from './adapters/dsh/records-tools.js'
import { registerDshCommunication } from './adapters/dsh/communication/wiring.js'
import { registerCommunicationUserRoutes } from './adapters/dsh/communication/user-routes.js'
import { startManagedCommunication, usesManagedCommunication } from './adapters/dsh/communication/managed.js'

export * from './core/shared.js'
export * from './core/fsx.js'
export * from './core/identity.js'
export * from './adapters/dsh/tools.js'
export * from './core/ui-open.js'
export * from './core/ledger.js'
export * from './adapters/dsh/messaging.js'
export * from './core/retire.js'
// 2.0（T16 收尾）：`declaration.js` / `registrations.js` / `pause.js` 三个旧账模块已整文件删除；
// 会话退役记录的存储层留在 `session-records.js`（从 pause.js 切片搬出，格式不变）。
export * from './core/session-records.js'
export * from './adapters/dsh/session-factory.js'
export * from './adapters/dsh/bootstrap.js'
export * from './adapters/dsh/commands.js'
export * from './adapters/dsh/menu.js'
export * from './adapters/dsh/hub.js'

const bridge = {
  name: 'domain-bridge',
  // sessionController / workspaceRegistry are deliberately NOT injected: a missing service must
  // degrade into an honest {created:false, reason} + pinned report, never into a loader failure.
  // See getSessionController() and getWorkspaceRegistry().
  inject: ['tools', 'agents'],
  apply(ctx, rawConfig, managed) {
    try {
      // portable: every machine-specific path comes from the portable runtime layer
      // (deployment config > <home>/config.json > env > <home> defaults). A missing/broken home or
      // config degrades to empty/candidate paths that the readers already treat as "no data", so
      // apply still registers all 11 tools and reports "0 domains" instead of throwing.
      const runtime = resolveRuntime(rawConfig)
      const communicationConfig = managed?.config ?? rawConfig?.communication
      const communicationEnv = managed?.env ?? process.env
      const governedMessaging = communicationConfig?.enabled !== false && Boolean(String(communicationConfig?.endpoint ?? '').trim())
      const config = {
        home: runtime.home,
        configFile: runtime.configFile,
        indexFile: runtime.indexFile,
        domainsFile: runtime.domainsFile,
        ownerCli: runtime.ownerCli,
        // v0.3.3: 新建负责人建完立刻设的权限档名（部署里可用 read-only / workspace-write /
        // danger-full-access；'' / 'none' / 'keep' / 'skip' ＝ 不动，保持宿主默认）。
        // 写成 !== undefined 而不是 ||，这样配置里显式写 '' 才算「关掉」，不会被默认值顶掉。
        // v0.6.4（安全默认）：缺省值由 danger-full-access 收窄为 workspace-write。后台负责人无人值守
        // 仍不会卡在「等人点同意」，但不再默认拿到全盘写权限；要 danger-full-access 必须自己显式配置。
        domainSessionPreset:
          rawConfig && rawConfig.domainSessionPreset !== undefined
            ? rawConfig.domainSessionPreset
            : 'workspace-write',
        // v0.6.0：新建负责人建完铺的模型（部署配置 > <home>/config.json > null＝不铺）。
        // 非法值在 resolveRuntime 里归一成 null，永不抛错。
        domainSessionModel: runtime.domainSessionModel,
        // F-15：体系根（/initialize 的体系层）走配置链——部署配置 systemRoot > DSH_SYSTEM_ROOT >
        // <home>/config.json > ''（未配置）。产品代码里不再有任何盘符缺省值；空值由回执如实
        // 报「体系根未配置」，绝不猜一个路径。
        systemRoot: runtime.systemRoot,
        // v0.4.0：政策轴（暂停）＋ 队列的落盘目录。默认＝`<home>/state`（见 defaultStateDir：
        // 运行期数据不写进插件包目录，也不写进项目的 _registry 树）。写成 !== undefined 而不是 ||，
        // 这样配置里显式写 '' 才会退回默认值。
        stateDir: rawConfig && rawConfig.stateDir !== undefined ? rawConfig.stateDir : '',
        // v0.8.15：会话工作台（hub / 拓扑 / 三维网络）的静态资源目录。缺省 `<home>/space`；
        // GUI 本体由 GUI 岗位独立维护（纯 HTML/CSS/JS），插件只按白名单把文件发出去（见 core/hub.js）。
        spaceDir: rawConfig && rawConfig.spaceDir !== undefined ? String(rawConfig.spaceDir) : '',
        // v1.0（T6）：安全日志开关。写成 `=== false` 才关（默认开）：拒绝/特权/完整性三类留痕写到
        // `<stateDir>/security.jsonl`；关掉后一条都不写，且**不创建**任何目录。
        securityLog: !(rawConfig && rawConfig.securityLog === false),
        // v0.9.x：「后台建好的会话自动切到前台」的开关（默认开）。写成 !== false：只有部署配置里
        // 明确写 false 才算关掉（批量建域会话时抢焦点很烦），关掉后客户端只出可点提示、不抢焦点。
        // 它只影响渲染层怎么处理 `/ui-open` 那条请求，host 仍照常记录（否则提示里连 id 都拿不到）。
        autoOpenSession: rawConfig && rawConfig.autoOpenSession === false ? false : true,
        // ── 1.0（T16a-1，2026-11-02 用户拍板 A 案）：**岗位有主但负责人离线时，默认先拉活再投**。
        // 为什么能这么做：`wake:'probe'` 真机实测证明宿主本来就支持（`ctx.agents.resume()`），不需要人点窗口；
        // 所以"没打开的会话 = 离线 = 离线不排队"不再是必然。写成 `=== false` 才关：
        // 关掉后 `send` 的行为与本刀之前**逐字一致**（回 ledger-owner-offline）。
        // 注意它**只**影响账本裁决出来的 ledger-owner-offline；显式按会话 id 投递不受影响
        // （否则"随便发个 id 就把老会话拉起来"）。拉活 ≠ 切前台：`ui-open.json` 一个字节都不写。
        autoWakeOnPostOwner: rawConfig && rawConfig.autoWakeOnPostOwner === false ? false : true,
      }

      // v0.7.0: build each definition ONCE, register it, and hand the SAME object to the command
      // layer — so /register, /handoff, /retire, /pause call the exact governance code the model
      // calls. A command is an orchestrator, never a second implementation.
      // ── 1.0 的 `defs`：只剩**还有人调**的入口。
      //   · `create` —— `/newpost` 一族（命令层编排要拿同一个实现）；
      //   · `send`   —— 通讯面（下面要把它包成"没有 force"的新入口）；
      //   · 其余三个 —— 直接注册成工具（见 TOOL_SURFACE_FROM_DEFS）。
      // 2.0（T16 收尾）删掉的三个键：`list`（旧声明册的会话列表）、`withdraw` / `listQueue`
      // （暂停队列的撤回/查询）。它们对应的工具在 1.0 已下线，实现随 `declaration.js` / `pause.js` 一起退役。
      // ── 1.0（体系主 2026-11-02）：这里**不放 claim / release / post / owners**。
      // 那四个旧实现写 `domains.json`，而五原语写 `posts.json` —— 同名不同物，
      // 谁在同一个 `defs` 里看到 `claim` 都会以为那是认领。命令层走独立通道 `primitives`。
      const boot = ensureSystemPost(stateRoot(config.stateDir), {
        name: path.basename(config.systemRoot || '') || '体系', securityEnabled: config.securityLog,
      })
      if (!boot.ok) warn(`System post provisioning unavailable: ${boot.message}`)
      const codexRelay = createDshCodexRelay(ctx, config, {
        allowLegacy: rawConfig?.codexRelay === true || process.env.DSH_DOMAIN_BRIDGE_CODEX_RELAY === '1',
      })
      const defs = {
        send: buildSendTool(ctx, config, codexRelay),
        create: buildCreateSessionTool(ctx, config),
        listModels: buildListModelsTool(ctx, config),
        setModel: buildSetModelTool(ctx, config),
        setDefaultModel: buildSetDefaultModelTool(ctx),
      }
      // v0.4.0：「已暂停」的人工控制入口 + 队列撤回入口；v0.6.0 模型分派；v0.6.1 全局默认模型入口。
      // 宿主没有对应 API 时工具照常注册、如实回 api-unavailable —— 注册本身永不抛。
      // v0.9.0（D3）：把 stateDir 交给注册收口——工具闸（退役者只放行只读工具）就加在那一个入口里。
      //
      // ── 1.0（T16a-1）**工具面收敛到 11 个** ──────────────────────────────────────────
      // `defs` 仍然**全建**（命令层还要拿它们做编排：/register、/newpost、/handoff 内部调的是同一份实现），
      // 但**只有下面这几个注册成工具**给模型看。下线的 8 个旧工具是：
      //   list_domain_sessions / send / claim / release_domain / post_domain
      //   list_domain_owners / withdraw_domain_message / list_domain_queue
      // 各自接手的 1.0 入口：`board`（谁在岗）/ `send`（收发）/ `claim`（认领）/ `release`（退役=交岗）
      // / `post`（开岗）/ `terminate`（终结）。`withdraw_domain_message` + `list_domain_queue` 不换代：
      // 那两项能力**是随「暂停」一起消失的**（暂停本就延后到 T12+ 下线），不是"忘了搬"。
      const TOOL_SURFACE_FROM_DEFS = ['create', 'listModels', 'setModel', 'setDefaultModel']
      for (const key of TOOL_SURFACE_FROM_DEFS) {
        if (defs[key]) registerTool(ctx, defs[key], { stateDir: config.stateDir })
      }
      // v1.0（T4）：五条原语（post / claim / handoff / release / terminate）在旧工具之外**并存注册**。
      // 身份只认宿主注入的 exec.agent.id；五个工具**都没有 force 参数**（不是隐藏，是压根不声明）。
      // 旧工具随 T12/T16 退役，届时这一层就是唯一入口。
      //
      // ⚠️ 2026-11-03（隔离测试抓到）：`postOwnerTools` **必须声明在 try 外**。
      // 原来写的是 `const postOwnerTools = …` 在 try 里，而下面第 185 行（现在的 `buildCommandDefs`）
      // 在 try 外用同一个名字 ⇒ `ReferenceError: postOwnerTools is not defined` ⇒ 被 apply 最外层的
      // catch 吞成一行 `apply failed:` warn ⇒ **命令、菜单路由、hub 路由、加载日志全部没执行**，
      // 而全仓测试一条都没红：apply 的契约是"永不抛"，测试只断言"不抛"。
      let postOwnerTools = null
      try {
        // Lifecycle notices still use the internal sender after a committed ledger change.
        postOwnerTools = buildPostOwnerTools(ctx, governedMessaging ? { ...config, defs } : config)
        // 1.0（体系主 2026-11-02）：命令层走**独立通道** `primitives`。
        // 不再往 `defs` 里塞 `postClaim` 这种近名键——那正是"同名不同物"这个坑的复刻。
        for (const definition of Object.values(postOwnerTools)) {
          registerTool(ctx, definition, { stateDir: config.stateDir })
        }
        // T9/J11：通讯面在 1.0 里保留（退役/无岗也要能收发）。新入口叫 `send`，**参数表里没有 force**：
        // 内部转调旧投递实现，但把 force 从入口一层就剥掉（不是隐藏，是新面根本不声明）。
        const sendDef = defs.send
        if (sendDef && !governedMessaging) {
          const { force: _force, ...sendProps } = (sendDef.parameters && sendDef.parameters.properties) || {}
          const sendV2 = {
            name: 'send',
            description:
              '**投递消息**（通讯面）：把一条消息投给一个岗位或会话。身份只认宿主；' +
              '没有 force（1.0 不再有「暂停放行」这个概念）。目标离线时如实报不可达。',
            parameters: { type: 'object', properties: sendProps },
            output: sendDef.output,
            async execute(args, exec) {
              const clean = { ...(args || {}) }
              delete clean.force
              return sendDef.execute(clean, exec)
            },
          }
          registerTool(ctx, sendV2, { stateDir: config.stateDir })
        }
      } catch (error) {
        // 新工具注册失败不许影响旧工具可用（apply 永不抛是既有纪律）。
        warn(`post-owner tools (v1.0) failed to register: ${error?.message || String(error)}`)
      }
      // Managed and external cores share the same adapter and owner gateway.
      // 适配器只做身份注入 / 消息形状 / 三档证据 / 按策略提交 / 重启对账；权限与存储都在核心服务。
      let disposeCommunication = () => {}
      try {
        disposeCommunication = registerDshCommunication(ctx, {
          raw: communicationConfig,
          config,
          env: communicationEnv,
        })
      } catch (error) {
        warn(`communication adapter wiring failed: ${error?.message || String(error)}`)
      }
      if (governedMessaging && communicationConfig?.userGatewayTokenEnv) {
        ctx.inject(['webServer', 'connection'], (userCtx) => {
          try {
            return registerCommunicationUserRoutes(userCtx, communicationConfig, { env: communicationEnv })
          } catch (error) {
            warn(`communication user routes failed: ${error?.message || String(error)}`)
          }
        })
      }
      // v0.7.0：宿主斜杠命令（1.0 是九条：/register /initialize /handoff /retire /release /post /newpost /unpost /deretire）。
      // v0.8.0：同一批定义既注册成命令，也挂到 popup 菜单路由上——一个实现，两个入口。
      // ⚠️ 0.8.1 修复：`ctx.get('commands')` / `ctx.get('webServer')` 在**未注入**时拿不到服务，
      // 于是命令没注册上（输入 /register 无反应）、菜单路由没挂上（弹出菜单后 404）。
      // 正确姿势是 `ctx.inject([...], child => ...)`，与 free-search 的 webServer 用法一致。
      // 五条原语建失败时 `postOwnerTools` 还是 null ⇒ 传 `{}`（命令层每个调用点都先判 `prims.x` 是否存在，
      // 缺了会如实回"原语不可用（插件未完整加载）"，而不是让整个 apply 停下来）。
      const writeToolDisposers = []
      for (const [register, name] of [[registerDeskSaveTool, 'desk_save_segment'], [registerRecordsTools, 'records tools']]) {
        try {
          const dispose = register(ctx, { config })
          if (typeof dispose === 'function') writeToolDisposers.push(dispose)
        } catch (error) {
          warn(name + ' registration failed: ' + (error?.message || String(error)))
        }
      }
      const commandDefs = buildCommandDefs(ctx, { primitives: postOwnerTools || {}, config, defs, runInitialize })
      // 两个服务必须注入在**同一个子作用域**里：菜单路由的执行阶段还要用 commands（执行命令）
      // 与 agents（拿调用者），跨作用域取不到。
      // v0.8.5 修根因：**这个回调必须 return 一个 disposer**。宿主只会收集 apply 的返回值；
      // 以前两个 register* 的 disposer 全被丢掉 ⇒ 插件在同一个进程里重载（HMR/停用再启用/装新版）
      // 时旧路由留在 webServer 的 exact 表里、新路由注册抛 duplicate 又被空 catch 吞掉，
      // 结果是 /run 与 /health 永远打到**已经失效的旧实例**上（真机症状：/run 报
      // `cannot get required service "commands" in inactive context`、/health 空体 400），
      // 命令弹窗点了什么都不发生，直到重启 dsh。
      ctx.inject(['commands', 'webServer'], (bridgeCtx) => {
        const disposers = []
        try {
          const dispose = registerCommandDefinitions(bridgeCtx, commandDefs, { stateDir: config.stateDir })
          if (typeof dispose === 'function') disposers.push(dispose)
        } catch (error) {
          warn(`command registration failed: ${error?.message || String(error)}`)
        }
        try {
          const dispose = registerMenuRoutes(bridgeCtx, {
            config, defs, runInitialize, commandDefs, primitives: postOwnerTools,
            verifyCodexThread: verifyDesktopThread, startCodexRelay: codexRelay.start,
          })
          if (typeof dispose === 'function') disposers.push(dispose)
          warn('command routes registered (/api/dsh-domain-bridge/{health,run,state,ui-open})')
        } catch (error) {
          warn(`menu routes failed: ${error?.message || String(error)}`)
        }
        // v0.8.15：工作台静态页（白名单 6 个固定路径；文件缺席回诚实的空态，不是 500）。
        try {
          const dispose = registerHubRoutes(bridgeCtx, config)
          if (typeof dispose === 'function') disposers.push(dispose)
          warn('hub routes registered (/api/dsh-domain-bridge/hub[,/view/*])')
        } catch (error) {
          warn(`hub routes failed: ${error?.message || String(error)}`)
        }
        /* 2026-11-17（前端阶段）：**岗位台**路由。
           `/desk` 发页面，`/desk/me` 与 `/desk/post` 给数据（概况复用 `/state` 的同一份投影，
           正文在宿主可信执行上下文里跑 `board({postId})` 取得，见 desk.js 的注释）。
           `/desk/segment` 是**受控写入口**：路由自己不写文件，只把请求交给
           `desk_save_segment` 工具，由宿主注入的执行主体判权限 + 校验读版本 + 操作号幂等。 */
        try {
          const dispose = registerDeskRoutes(bridgeCtx, { config })
          if (typeof dispose === 'function') disposers.push(dispose)
          warn('desk routes registered (/api/dsh-domain-bridge/{desk,desk/me,desk/ticket,desk/post,desk/segment}; read+save need a host-issued session ticket from /desk; the overview detail edit at POST /hub/post is host-owner only and needs no ticket)')
        } catch (error) {
          warn(`desk routes failed: ${error?.message || String(error)}`)
        }
        return () => {
          for (const dispose of disposers) {
            try {
              dispose()
            } catch {
              /* a dispose failure must never block the rest */
            }
          }
        }
      })
      warn(
        // 1.0 工具面：**逐条点名**，不许只报个数字（数字对了但漏注册某个工具，没人看得出来）。
        `loaded v${VERSION} (tools: create_domain_session, list_models, set_model, set_default_model, ` +
          `post, claim, handoff, release, terminate, set_duty, board${governedMessaging ? '' : ', send'}; ` +
          `home: ${config.home || '(none)'}; ` +
          `config: ${runtime.configFile || '(none)'}${runtime.configError ? ` [read failed: ${runtime.configError}]` : ''}; ` +
          `indexFile: ${config.indexFile} [${runtime.indexFileSource}]; ` +
          `domainsFile: ${config.domainsFile} [${runtime.domainsFileSource}]; ` +
          `ownerCli: ${config.ownerCli || '(none)'} [${runtime.ownerCliSource}]; ` +
          `domainSessionModel: ` +
          (config.domainSessionModel
            ? `${config.domainSessionModel.provider}/${config.domainSessionModel.model}` +
              (config.domainSessionModel.reasoningEffort ? ` (effort=${config.domainSessionModel.reasoningEffort})` : '') +
              ` [${runtime.domainSessionModelSource}]`
            : `(none) [${runtime.domainSessionModelSource}]`) +
          `; ` +
          `systemRoot: ${config.systemRoot || '(unset)'} [${runtime.systemRootSource}]; ` +
          `stateDir: ${stateRoot(config.stateDir)})`,
      )
      codexRelay.resume()
      const stopRelay = codexRelay.stop
      return () => {
        for (const dispose of writeToolDisposers) {
          try { dispose() } catch { /* Remaining tools still need cleanup. */ }
        }
        try {
          if (typeof stopRelay === 'function') stopRelay()
        } catch {
          /* 停止中继失败不许挡住通信适配器的清理 */
        }
        try {
          if (typeof disposeCommunication === 'function') disposeCommunication()
        } catch {
          /* 清理失败只影响定时器/日志，不影响已注册的其它能力 */
        } finally {
          managed?.stop()
        }
      }
    } catch (error) {
      managed?.stop()
      // apply 永不抛错：宁可少几个工具，也不能让加载器硬失败。
      warn(`apply failed: ${error?.message || String(error)}`)
    }
  },
}

export default {
  ...bridge,
  apply(ctx, rawConfig) {
    const raw = rawConfig?.communication
    if (!usesManagedCommunication(raw)) return bridge.apply(ctx, rawConfig)
    const start = async () => {
      try {
        return await startManagedCommunication(raw, stateRoot(rawConfig.stateDir), warn)
      } catch (error) {
        warn('managed communication unavailable: ' + (error?.message || String(error)))
      }
    }
    return start().then((managed) => bridge.apply(ctx, rawConfig, managed))
  },
}
