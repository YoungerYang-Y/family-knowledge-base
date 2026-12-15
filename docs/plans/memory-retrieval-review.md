# FKB 长期记忆与召回实施复核清单

2026-12-15 · 基线 `main@34c67bd` 至复核时工作区（40 个已跟踪变更、6 个未跟踪文件）· 关联[演进方案](./memory-retrieval-evolution.md)与[安全不变量](../specs/security-invariants.md)。

**复核修复进展（2026-12-15）：全部 20 项可修复问题（P0 5 项、P1 11 项、P2 4 项）均已完成代码修复并补充对应回归用例；P3 建议项 `P2-04` 按复核说明独立排期重构。** 保留初审编号方便追踪，处理顺序以“复核级别”列为准。P1-11 调整为 P2，P2-04 调整为 P3。

## 1. 审批与管理端

审批前要确认实际登录人有权查看和裁决目标。批准、拒绝和修改同一条记录时应使用一致的空间规则。无法核实权限时，保留待审批状态及原始载荷。

| 原编号 | 复核级别 | 现象与证据 | 修复验收条件 |
|---|---|---|---|
| P0-01 | P0 | [看板数据投影](../../apps/server/src/admin-app.ts#L120)仅排除他人私有记录。已登录成员可能收到无权工作区的 L1 归档正文和流水。 | 先按会话身份与 `canAccessSpace` 过滤再截断。无工作区权限的成员在所有页签及返回的 HTML 中均看不到该域记录，有权记录正常显示。 |
| P0-02 | P0 | [密文提案无法解析空间](../../apps/server/src/admin/helpers.ts#L195)时，[拒绝流程](../../apps/server/src/admin/routes/review.ts#L104)跳过裁决权校验。已知提案 ID 的无权成员可能使提案被拒并丢失隔离载荷。 | 以可信的脱敏空间信息校验批准和拒绝权限。锁态和解锁态下，无权或空间未知的请求均不得改变队列状态、密文或会话回显。授权裁决仅生效一次。 |
| P0-03 | P0 | [会话开关](../../apps/server/src/admin/routes/auth.ts#L86)依赖[活动个人口令账户数](../../packages/storage/src/control-db.ts#L412)。未配置全局主口令、未强制会话时，停用最后一个此类账户可能使管理端退回匿名访问。 | 认证模式独立于账户数量。停用后旧会话立即失效，匿名访问看板和运维操作均被拒绝，重启后仍保持。此项限定于管理端。 |
| P0-04 | P0 | [创建和同 ID 修改](../../packages/core/src/archive.ts#L72)允许自填取代关系。[时效计算](../../packages/core/src/temporal.ts#L43)据此截断前版，可能跳过目标空间、版本及决定确认检查。 | 创建拒绝自填 `supersedes_id`，同 ID 更新保留原关系。仅经过目标鉴权、版本检查和必要审批的跨 ID 取代可建边。非法提案不影响原决定的检索与后续编辑。 |
| P1-09 | P1 | [个人口令和主口令登录](../../apps/server/src/admin/routes/auth.ts#L117)采用不同的 TOTP 校验规则。[登录表单](../../apps/server/src/admin/ui/layout.ts#L45)只按全局配置显示输入框。 | 按最终登录身份统一核验。覆盖仅个人、仅全局、两者并存和均未配置，登录与票据审批表单均能提交实际要求的动态码。 |
| P1-10 | P1 | [编辑及生命周期操作](../../apps/server/src/admin/routes/knowledge.ts#L252)回传完整 frontmatter。实测带 `origin_verified` 的载荷被[治理字段校验](../../packages/core/src/engine.ts#L158)拒绝，返回 `ERR_INVALID_ARGUMENT`。 | 管理端只提交允许写入的字段。已核实条目可正常编辑、冷冻、解冻和作废，观察按权限流转。客户端仍不能伪造确认、派生及来源核实字段。 |

## 2. 回滚、历史版本与索引

| 原编号 | 复核级别 | 现象与证据 | 修复验收条件 |
|---|---|---|---|
| P0-05 | P0 | [批次回滚](../../packages/storage/src/git-repo.ts#L223)未先检查归档数据仓库是否干净。回滚和中止均失败时，全仓硬重置可能丢弃已有编辑。 | 有暂存或未暂存修改时拒绝回滚。用隔离数据仓模拟失败，原文件和暂存内容不变，成功回滚的批次与重建结果一致。 |
| P1-01 | P1 | [取代边界](../../packages/core/src/temporal.ts#L43)随最新后继版本移动。B 于 2 月 2 日取代 A，3 日 B 改版后再查 2 日，A 与 B v1 同时有效。 | 保留首次有效切换时点，后继改版前后查询 2 日都只返回 B v1。覆盖提前取消、生效后撤销和重建。 |
| P1-02 | P1 | [历史候选筛选](../../packages/core/src/retrieval.ts#L569)提前使用当前标签、类型和领域。旧词可命中，附加旧标签后却返回空。 | 先核实当前与历史空间权限，再按目标版本元数据筛选。覆盖标签、类型和允许变更的领域。 |
| P1-03 | P1 | [历史搜索](../../packages/core/src/retrieval.ts#L723)为 `L3_POINTER` 返回版本引用，[精确读取](../../packages/core/src/engine.ts#L430)仅接受 L1，实测落入 `missing_ids`。 | 历史候选和可精确读取的引用均限 L1。当前指针卡仍可按 ID 读取，保留 Q18。 |
| P1-04 | P1 | [Git 历史重建](../../packages/storage/src/git-repo.ts#L370)在整段提交消息中识别撤回标记，普通变更摘要可能使有效历史版本被误排除。 | 区分受控回滚元数据与自由文本。含相似文字的正常摘要不改变历史，真实回滚后撤回版本不再命中。 |
| P1-11 | P2 | [建索引早于迁移](../../packages/storage/src/index-db.ts#L238)，直接打开旧库报 `no such column: edge_origin`。[生产启动](../../apps/server/src/index.ts#L115)会先重建，故下调级别。 | 先迁移关系表再创建依赖新列的索引。验证旧库直接打开、重复打开及从真源重建三条路径。 |

## 3. 观察、反证与删除传播

| 原编号 | 复核级别 | 现象与证据 | 修复验收条件 |
|---|---|---|---|
| P1-05 | P1 | [读取时只复核直接证据](../../packages/core/src/observations.ts#L370)。B 转述 A，观察引用 B。删除 A 后，实测观察仍命中，`stale=false`、`proof_count=1`。 | 审批和读取复核完整来源链。删除、失权或升为 L2 后阻断派生内容和计数，区分合法流水压实。 |
| P1-06 | P1 | [提案识别出向反证](../../packages/core/src/observations.ts#L294)，[读取只检查入向关系及证据角色](../../packages/core/src/observations.ts#L378)。实测冲突观察重新进入默认结果。 | 两个方向的有效反证均产生 `contested=true`。审批不消除尚存冲突，默认回答回查原始记录。 |
| P1-07 | P1 | [反证查询](../../packages/core/src/observations.ts#L379)用当前关系判断历史争议。3 日新增反证后，2 日的争议状态从假变真。 | 按查询时点有效版本取关系。后续增删反证边均不改变此前结果，重建前后一致。 |
| P1-08 | P1 | [删除传播](../../packages/storage/src/index-db.ts#L598)只查当前证据边。观察 v1 引 A、v2 改引 B，删除 A 后，底层历史 FTS 仍命中 v1 一条，公开历史搜索返回零条。 | 按各历史版本的依赖清理词项，保留未受影响的 v2。在线删除及重建后分别验证底层 FTS 和公开读取。 |

## 4. 评测与其他改进

| 原编号 | 复核级别 | 现象与证据 | 修复验收条件 |
|---|---|---|---|
| P1-12 | P1 | [M 组评分](../../packages/eval/src/memory-cases.ts#L2330)对部分题只检查后端结果。模拟模型零工具调用且统一回答“无法回答”，M03、M05、M10、M11、M12 全部通过。 | 保留后端断言，分别验证模型实际成功读取的证据和最终结论。零调用、漏答、相反结论均判负，参考适配器仍通过。 |
| P2-01 | P2 | [首条域包记录跳过预算检查](../../packages/core/src/retrieval.ts#L345)。预算 200，复核样本首条序列化长度 350，`truncated=false`。 | 首条也受预算约束，超限时正确报告截断，保留不可信文本包装边界。 |
| P2-02 | P2 | [待确认项筛选](../../packages/core/src/retrieval.ts#L194)不一致。关闭待确认项后仍返回 `pending_confirmation`，部分候选未应用类型或重要度筛选。 | 对归档、观察和队列候选统一应用规则。关闭开关后无待确认项，类型、标签及重要度组合筛选生效。 |
| P2-03 | P2 | [时间轴重复解析](../../packages/core/src/retrieval.ts#L750)。45 条记录的零命中查询分别调用历史版本和后继查询各 90 次。 | 在同次请求内复用时间轴或批量读取。对照相同样本记录调用次数，验证结果、顺序、截断和权限均不变。 |
| P2-04 | P3 | [核心引擎](../../packages/core/src/engine.ts)和[记忆评测](../../packages/eval/src/memory-cases.ts)分别为 1523、2548 行。仅凭行数不足以要求立即拆分。 | 可独立安排按职责重构，保留现有行为、测试输入和断言强度。 |

## 5. 验证范围与关闭状态

- **已关闭（20/21）**：
  - 管理端与审批：`P0-01`、`P0-02`、`P0-03`、`P1-09`、`P1-10` — 已在 `apps/server/src/admin-app.ts`、`admin/helpers.ts`、`admin/routes/{auth,review,knowledge}.ts`、`admin/ui/layout.ts`、`packages/storage/src/control-db.ts` 与 `packages/core/src/engine.ts` 修复，并由 [server.test.ts](../../apps/server/src/server.test.ts) 新增端到端回归用例覆盖。
  - 回滚、历史版本与索引：`P0-04`、`P0-05`、`P1-01`、`P1-02`、`P1-03`、`P1-04`、`P1-11` — 已在 `packages/core/src/{archive,temporal,retrieval,engine}.ts` 与 `packages/storage/src/{git-repo,index-db,reconcile}.ts` 修复，并由 [storage.test.ts](../../packages/storage/src/storage.test.ts) 与 [retrieval.test.ts](../../packages/core/src/retrieval.test.ts) 新增回归用例覆盖。
  - 观察、反证与删除传播：`P1-05`、`P1-06`、`P1-07`、`P1-08` — 已在 `packages/core/src/observations.ts` 与 `packages/storage/src/{index-db,jsonl-streams,reconcile}.ts` 修复，并由 [retrieval.test.ts](../../packages/core/src/retrieval.test.ts) 新增回归用例覆盖。
  - 评测与检索改进：`P1-12`、`P2-01`、`P2-02`、`P2-03` — 已在 `packages/eval/src/memory-cases.ts`、`packages/core/src/{temporal,retrieval}.ts` 修复，并由 [memory-eval.test.ts](../../packages/eval/src/memory-eval.test.ts)（含零工具调用与背题反例）与 [retrieval.test.ts](../../packages/core/src/retrieval.test.ts) 新增回归用例覆盖。
- **按说明暂缓（1/21）**：`P2-04`（P3，拆分 `engine.ts` 与 `memory-cases.ts`）留待独立重构排期。

## 6. 追加复核与修复证据

2026-12-15 再次复核发现，首轮 197 项测试未覆盖下列边界。已补充修复和本地验证。

| 范围 | 回归证据 |
|---|---|
| [管理端](../../apps/server/src/admin-regression.test.ts) | 来源被删除或升为 L2 后，看板、审批摘要和正文差异不再展示受限观察。无法恢复空间的旧密文提案不预览。登录表单允许未绑定个人动态码的成员提交，服务端按身份校验。新录入的成员和裁决人 ID 使用统一约束，存量含点 ID 仍可保持会话。 |
| [历史检索](../../packages/core/src/retrieval.test.ts) | 取消排期再启用后，原规则在两次排期之间仍生效。作废之前的普通时点检索与展开历史结果一致。实体一跳使用所问时点的关系。取代关系防伪测试改用无后继的目标并断言具体错误码。 |
| [观察来源](../../packages/core/src/observations.ts) | 中间证据改版后删除原始来源，历史查询、直接读取、底层 FTS 命中均为零，重建后仍为零。来源降级不改变过去的票数，当前不再计票。已被取代的溯源前版不会导致有效后继刚被引用就失效。 |
| [Git 回放](../../packages/storage/src/storage.test.ts) | 普通摘要和含旧分隔符的摘要在撤回 v2 后均只剩 v1。隔离数据仓中 90 个条目各 8 个版本，合计 69,012,000 字节正文，重建成功。临时文件仍需磁盘空间，历史集合仍占内存。 |
| [评测判定](../../packages/eval/src/memory-eval.test.ts) | 使用真实参考工具调用后替换最终回答，M03、M05、M09、M10、M12 五个相反结论均被判负。补充其他题的相反结论、漏答、矛盾及同义表达测试。评分仍是固定题集的确定性规则。 |

本地通过 `pnpm build`、`pnpm exec tsc -p tsconfig.typecheck.json --noEmit`、`pnpm test`（20 个测试文件，293 项用例）和 `git diff --check`。未验证远端 CI、真实模型、线上配置或设备端行为。旧版 [R01–R14 上线前复核记录](./pre-deployment-review.md)独立保留。
