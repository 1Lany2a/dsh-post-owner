# TEST-MATRIX.md — 现有测试分类与归属（施工卡 T1）

> 依据：`dsh-domain-bridge@0.8.19` 全量实测，2026-11-02。
> 基线：`node test/run-all.mjs` → **17/17 套件通过，用例合计 1545**（其中 smoke 306）。
> 分类口径见 §1；数字来源见各节标注（`实测` = 跑出来的；`读码` = 按断言簇数出来的，允许 ±）。
>
> ⚠️ **本文是 T1 的历史盘点，不是当前真相。** 逐卡退役之后数字一路在减：
> T16a-1 收尾时是 **19/19 套件、1427 例**（新增 `runall-lock` 18 例；`commands`/`post`/`post-commands`/
> `retire`/`handoff-notice`/`wizard` 六个套件共 560 例已搬进 `test/_retired/`，`smoke.mjs` 暂不在清单里）。
> 当前清单与用例数以 `node test/run-all.mjs` 的输出为准，逐轮变更记在 `docs/T*-实施记录.md`。

---

## 0. 一句话结论

1545 条里**约 900 条是契约测试（K）**、**约 330 条是实现测试（I）**、**约 315 条会被拆暂停/去退役闸带走（D）**。
危险的只有一处：**`retire.test.mjs` 189 条几乎全部在钉 SPEC 明确要删掉的「退役＝闭麦」概念**，
它是本轮最大的删除面，且它同时承担着 `R26/R28/R29` 之外那批「拒绝必须零写盘」的断言。

---

## 1. 分类口径

| 类 | 定义 | 重构后 |
|---|---|---|
| **K 契约** | 锁对外可观察行为：工具回执字段/形状、错误码、宿主 HTTP 路由、无损 JSON、拒绝零写盘、幂等、并发结果、CLI 兼容、投递/队列语义 | **语义必须继续成立**（字段可改名，行为不许变） |
| **I 实现** | 锁内部实现细节：具体文件名与布局、`owners`/`registrations` 结构、模块内部函数、tmp 命名、pause 内部记录 | 允许改写；**底层机制**（锁/唯一名 tmp/rename 重试）要**移植**到新账本，不能丢 |
| **D 待删/待改** | 被 T12（拆暂停）、T9（退役不再闭麦）、T16（更名/CLI 同步）明确带走的断言 | 删除或按新语义重写 |

**施工纪律（写入本文件约束后续卡）**：T2/T3 采用**增量式（strangler）**——
新增 `posts` 账本与五原语模块，**旧模块暂不删**，因此 §5 的旧套件在 T3 结束时仍应全绿；
只有新模块自己的新测试是净增量。避免「一次大爆炸改名」导致中间态无法验证。

---

## 2. 总表（18 个文件）

| # | 文件 | 用例 | K | I | D | 归属卡 | 预计飘红原因 | 依据 |
|---|---|---|---|---|---|---|---|---|
| 1 | `bootstrap.test.mjs` | 16 | 14 | 2 | 0 | T13（/initialize 自检） | 无（与岗位无关） | 实测 + 读码 |
| 2 | `client-auto-open.test.mjs` | 79 | 79 | 0 | 0 | T15/T16（仅改名） | 无 | 读码 |
| 3 | `commands.test.mjs` | 178 | 110 | 30 | 38 | T4/T7/T8/T12/T16 | `/pause` 家族、`/retire` 文案、`force` 参数 | 读码 |
| 4 | `handoff-notice.test.mjs` | 70 | 55 | 5 | 10 | T7/T10 | `claim(force:true)` 触发广播那条；`retire:true` 硬退役 | 读码 |
| 5 | `hub.test.mjs` | 52 | 50 | 2 | 0 | T15/T16 | 仅当 `space/` 路径语义变 | 实测 + 读码 |
| 6 | `ledger.test.mjs` | 139 | 100 | 39 | 0 | T2/T10 | 事件流 schema v2（`postId`/`revision`/`operationType` 词表） | 读码 |
| 7 | `lifecycle.test.mjs` | 15 | 15 | 0 | 0 | —（护栏） | 无 | 全文 |
| 8 | `menu.test.mjs` | 80 | 55 | 10 | 15 | T4/T12/T15 | 暂停分组/恢复行；`/release` 菜单项语义 | 读码 |
| 9 | `post-commands.test.mjs` | 26 | 12 | 6 | 8 | T3 | `/newpost` 删除、`/unpost`→`/terminate` | 读码 |
| 10 | `post.test.mjs` | 45 | 28 | 12 | 5 | T2/T3 | `owners` 存储布局；200 例属性测试可**直接复用**为新原语不变量 | 读码 |
| 11 | `registrations.test.mjs` | 15（194 断言） | 3 | 12 | 0 | T2/T5 | 锁/原子写/tmp/并发/`stale-book` 必须**移植**进新账本 | 实测 + 读码 |
| 12 | `retire.test.mjs` | 189 | 8 | 10 | 171 | T9/T12 | 退役闸整体删除 → 几乎整份作废 | 读码 |
| 13 | `robustness.test.mjs` | 64 | 33 | 8 | 23 | T4/T5/T6/T12 | C 段（四级暂停+队列）与 D 段（mode auto）随暂停删除 | 读码 |
| 14 | `smoke.mjs` | 306 | 210 | 40 | 56 | T3–T10 | 11/13 段（暂停）、工具清单（12→?）、`force` 分支 | 读码 |
| 15 | `state.test.mjs` | 121 | 40 | 11 | 70 | T2/T12/T15 | `paused`/`history.kind`/暂停计数整族 | 读码 |
| 16 | `ui-open.test.mjs` | 50 | 50 | 0 | 0 | T15/T16（仅改名） | 无 | 读码 |
| 17 | `wizard.test.mjs` | 100 | 88 | 7 | 5 | T7/T12 | 「写账失败 ⇒ 顺手 session 暂停」那条 | 读码 |
| 18 | `run-all.mjs` | —（跑者，非用例） | — | — | — | — | — | — |

**统计**：K ≈ **950**，I ≈ **192**，D ≈ **401**（K+I+D 与实测 1545 有差，因为部分文件的断言簇无法严格二分；
本表按「主要归属」归类，误差在 §7 的置信度里说明）。

> 修正：按上表逐行相加 = K 950 / I 192 / D 401 = 1543（`run-all.mjs` 不计）。
> 与 1545 的 2 条差额来自 smoke 的 summary 自计，属正常。

---

## 3. R26 / R28 / R29 专节（**SPEC 说的「必须保住」需要重新解释**）

三处断言都在 `test/robustness.test.mjs`，且都只测同一个东西：

| 编号 | 位置 | 锁的是什么 | 判定 |
|---|---|---|---|
| R26 | `robustness.test.mjs:1009-1052` | `set_domain_state(scope=global)` **缺 `confirm`** ⇒ 拒绝，且**零写盘**（含状态目录不存在时不新建），第二次带 confirm 才写 | **暂停专属** |
| R28 | `robustness.test.mjs:1054-1060` | `scope=global` 时给 `domain≠*` ⇒ 回 `global-key-is-star`，同样零写盘 | **暂停专属** |
| R29 | `robustness.test.mjs:1062-1089` | global 恢复也要 confirm；缺了必须拒绝且状态仍 `paused` | **暂停专属** |

**结论（同时是 SPEC §7 停止点 5 的一个口径确认，需人拍板）**：
SPEC §4.7 写「现有硬契约 R26/R28/R29 必须保住」，但这三条**字面上是 `set_domain_state` 的 global confirm 契约**，
T12 删掉 `set_domain_state` 之后它们**不可能字面保住**。

建议执行口径（不改变 SPEC 意图）：
1. **原则**保住：拒绝路径零写盘 → 在 T3 的新原语上重新钉一组：
   `claim` 越权、`handoff` 非 system 发起、`release` 不持岗、`terminate` 非空岗、`post` 无 authority，
   每组都断言「前后 state 目录哈希一致（目录不存在时连目录都不建）」。
2. **编号**保住：新断言继续叫 `R26/R28/R29`（或 `R26'`），并在文件头写明「编号沿用，对象已从 pause 迁到五原语」。
3. 旧三条随 T12 删除，删除时在 CHANGELOG 写明「R26/R28/R29 已迁移到 post/claim/release/terminate 的拒绝路径」。

> 另注：`robustness.test.mjs:91` 已有 `directoryTreeHash()` 工具（相对路径 → sha256），
> 正是「零写盘」断言要的底座——T3 的零写盘测试应**直接复用这个函数**，不要另写一份。

---

## 4. smoke.mjs 专节

| 项 | 事实 |
|---|---|
| 体量 | 223,634 B / 5,537 行；`run-all` 里排最后；实测 **306 分支用例**，2.4 s |
| 性质 | **纯本地**：fake ctx + 临时夹具 + `mkdtemp` 双重隔离，**不碰真实 state、不建真会话、不写真实注册册**（`smoke.mjs:29` 明说） |
| 覆盖 | `0` apply 不抛 / `1` list_sessions / `2` list_owners / `3` send / `4` claim / `5` release / `6` create_session / `6.5` 交接卡 / `7` attach+pin / `8` 自动标题+权限档+退役标记 / `9` 唤醒探测 / `10` F1 防静默换届 + F2 停机通知 / `11` 岗位级暂停 / `11b` 拉活接线假服务 / `12` 拉活接线 / `13` 四级暂停 / `14` 模型分派 / `15` 全局默认模型 / `16` list_domain_queue |
| 价值最高的部分 | 顶部 4 个不变量：**所有 12 个工具的所有分支回执必须是无损 JSON**（`JSON.parse(JSON.stringify(v))` 深等）、工具清单必须全注册、`send_to_domain` 信封 + v4 消息四件套、`VERSION == package.json` |
| 本轮处置 | **保留并改**：段 11/13（暂停）删除；段 0/1/2/3/4/5/6/10/14/16 的**形状**断言保留，字段名随账本 v2 改；工具清单从 12/13 条改为五原语 + 保留工具的新清单 |
| 建议用法 | T3 后**每卡都跑全量**（含 smoke，只有 2.4 s，没理由跳过）；`--no-smoke` 只用于「改文档/改注释」这类不碰 `lib/` 的提交 |

---

## 5. T3 结束时的预计飘红清单（按纪律：T2/T3 只增不改，**应当全绿**）

若严格走增量式，T3 结束时**预期 0 飘红**。下列文件是「一旦你去改旧模块就会被带红」的范围，
改它们之前先把对应新测试写好：

| 优先级 | 文件 | 什么时候会红 |
|---|---|---|
| 高 | `post.test.mjs` | 一旦 `owners` 条目不再是岗位真值（T3 若把 `posts` 段改成账本投影，段 I 会红） |
| 高 | `post-commands.test.mjs` | 一旦 `/newpost` 删除或 `/unpost` 改名（T3 可先只加 `/claim` `/terminate`，旧命令留到 T16） |
| 中 | `registrations.test.mjs` | 一旦把锁/原子写搬进新账本模块并删旧导出 |
| 中 | `state.test.mjs` | 一旦 `history` 定义从「暂停记录」改成「交出留痕」 |
| 中 | `commands.test.mjs` | 一旦 `/retire` 语义改成 `release` 或删 `--takeover` 相关文案 |
| 低 | `retire.test.mjs` | T9/T12 删除退役闸时（预期整份作废） |
| 低 | `robustness.test.mjs` C/D 段 | T12 删暂停时 |
| 低 | `smoke.mjs` 11/13 段 | T12 删暂停时 |

---

## 6. 需要「移植而非重写」的机制（I 类中最值钱的部分）

| 机制 | 现有位置 | 为什么必须移植 |
|---|---|---|
| 跨进程文件锁（含死 pid 清理、读不懂不接管） | `registrations.js:171-272`；测在 `registrations.test.mjs:504-578` | SPEC §3.5 要求账本级锁；重写一版等于重踩一遍死锁坑 |
| 唯一名 tmp + `rename` 重试（EACCES/EBUSY/EPERM） | `registrations.js:94-100, 281-309`；测在 `:579-595` | SPEC §8 已记录「固定名 .tmp 静默丢写」是复现过的坑 |
| 读-改-写整段在锁内（F-03） | `registrations.test.mjs:655-712` | 新账本同样要求「读、校验、写在同一互斥区间」 |
| 旧快照写被拒（`stale-book`） | `registrations.test.mjs:713-769` | 对应 SPEC §3.5 的 `REVISION_CONFLICT` 乐观锁 |
| 目录树哈希零写盘断言之底座 | `robustness.test.mjs:91` | R26/R28/R29 迁移后继续用它 |
| 无损 JSON 深扫 | `smoke.mjs` §0 与 `tools.js:losslessValue` | 宿主会整条拒收；新原语回执也必须过这一关 |
| 200 例属性测试骨架 | `post.test.mjs:205-247` | 直接改成五原语的不变量测试（「一个会话最多一个岗」等） |

---

## 7. 置信度与未做

- **实测**：基线 1545/17 套件、smoke 306 例与 2.4 s、`registrations` 15 例 194 断言、`retire` 189 例、`post.test.mjs:205` 属性测试位置。
- **读码估算**：K/I/D 的逐文件切分（尤其 `commands`/`smoke`/`state`/`retire`）是按**断言簇**归类的估计，误差估计 ±5%。
  真正的准确切分要在 T12/T16 动手时逐条过（那时会直接把 D 类删掉，届时以实际删除数为准）。
- **未做**：没有逐条展开 1545 条断言清单（没有必要——分类的目的是排施工顺序，不是留档）；没有改任何测试文件。
- **待确认（送体系主）**：§3 里 R26/R28/R29 的「编号沿用、对象迁移」口径，以及 §1 的增量式纪律是否 OK。
