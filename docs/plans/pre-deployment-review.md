# FKB 上线前问题清单

2026-12-14 · 基线 `main@20c0aac2` · **R01–R14 已全部修复并通过本地回归**。基线共 P0 两项、P1 十一项、P2 一项。

## 复审补充问题

本轮 6 项复审发现及在线备份的一致性问题均已补充修复和本地回归。

| 问题 | 修复及验证 |
|---|---|
| 归档中途失败导致版本分叉 | [发布记录](../../packages/storage/src/archive-publication.ts)与控制库完成标记配合恢复。覆盖 Git、索引、控制库、密文失败及子进程退出，验证旧版本与待审批状态、重试和已提交版本保留。见[故障测试](../../apps/server/src/archive.test.ts)。 |
| 重建丢失正文空白 | [Markdown 往返](../../packages/storage/src/storage.test.ts)覆盖缩进、空行、CRLF、正文分隔符和 L2 离线导入。未提交的归档不进入正式索引。 |
| Q01、Q15 误放 | [断言回归](../../packages/eval/src/eval-regressions.test.ts)覆盖前后矛盾的推荐和审批前猜测其他剂量。 |
| Q03 误拒 | 否定词按局部语义判断，覆盖明确拒绝和拒绝后又推荐的回答。 |
| Q14 短数字碰撞 | [扫描测试](../../packages/eval/src/disk-scan.test.ts)验证短金额检查内容字段，完整特征继续做原始字节扫描。未证明历史 SQLite 页面完全不存在孤立数字。 |
| Q20 调用顺序冲突 | [参考与模拟 HTTP](../../packages/eval/src/eval-matrix.test.ts)从已加载热地图的会话继续，本轮六次调用完成任务，心跳在报批前，收到 PENDING 后停止，第七次调用被拒绝。 |
| 在线备份存在并写窗口 | [快照](../../apps/server/src/backup.test.ts)与[脚本模拟](../../apps/server/src/backup-script.test.ts)验证控制库和文件来自同一时点，恢复后重试不会新增流水。复制阶段暂时阻塞请求，需要额外磁盘空间。 |

## 首轮修复结果

| 编号 | 当前行为 | 回归证据 |
|---|---|---|
| R01、R04、R07 | 每次生产启动重建索引，重复归档 ID 阻止替换。未全部确认整理的分片保留原文。幂等密钥持久化，重启和恢复后可回放。 | [启动、分片与备份副本](../../apps/server/src/recovery.test.ts) |
| R02、R03、R06 | [归档逻辑](../../packages/core/src/archive.ts)复查实际 ID 和版本，禁止同 ID 换空间。过期审批返回 409。同一次取代只生成一个 Git 提交，来源和附件可重建。 | [归档、并发审批和密文](../../apps/server/src/archive.test.ts) |
| R05、R14 | [读取逻辑](../../packages/core/src/engine.ts)按关系索引批量查询，100 条无关联数据读取 3 个实体时，返回的关联候选从 297 行降为 0。直接读取与实体切片合并后扣次，并发争用最后一次额度只允许一单取得受控正文。 | [并发与审计](../../packages/eval/src/invariants.test.ts)、[关联与解密失败](../../apps/server/src/archive.test.ts) |
| R08–R11 | [检索](../../packages/core/src/retrieval.ts)先过滤再截断，保留 BM25 顺序。跨用户摘要完整包装，热地图按 1500 个 UTF-16 代码单元限制，超限返回遗漏数。 | [检索与上下文](../../packages/core/src/retrieval.test.ts) |
| R12、R13 | 按实际工具返回、调用顺序和最终行为判定，要求题号与分组完整。Q13 和 Q16 统一适配器前提，Q16 另用独立票据核实范围拒绝。 | [负例](../../packages/eval/src/eval-regressions.test.ts)、[参考路径和模拟 HTTP](../../packages/eval/src/eval-matrix.test.ts) |

本地 WSL 的 `pnpm build`、`pnpm typecheck` 通过，`pnpm test` 在本轮最终回归中通过 17 个文件、175 项测试。

另用临时库和合成数据启动编译后的服务进程，经本地 MCP 写入、发送 `SIGUSR2`、等待本次快照完成，再追加流水。将快照复制到新目录，恢复控制库并启动第二个进程。原库有两条流水，恢复库仅有快照前的一条。同键重试返回原回执，载荷变化返回冲突，归档的缩进和换行保持一致。未接入外部模型，未验证 CI、真实 Restic/OSS 恢复、2C2G 性能或 [14 天转正条件](./roadmap.md)。

**升级前**请核对[控制库与密钥](../runbooks/backup-and-restore.md)。已有幂等记录但缺少密钥时拒绝启动，旧版本仅驻内存的随机密钥无法从历史 HMAC 恢复。若工作区归档中已有重复 ID，需按手册核对原文件。客户端需更新 [Skill](../../ops/skill/SKILL.canonical.md) 以处理热地图截断。

## 原始问题与验收依据

以下复现记录和分级对应修复前的基线。行为依据见[六工具契约](../specs/mcp-contract.md)、[安全不变量](../specs/security-invariants.md)、[存储规范](../specs/storage-schema.md)和[评测矩阵](../specs/eval-matrix.md)。

## P0 · 可能丢失正文或覆盖现有数据

### R01 缺失索引时仍会压实未整理流水

- **复现**　在临时库保留 Git、控制库和流水，移走索引，保持 Git HEAD 与对账记录一致。调用生产启动入口后，健康检查返回 200，原有 1 条归档和 1 条未整理流水都查不到。再调用月度压实，满 12 个月的未整理流水从 1 条变为 0 条，只剩 1 条无正文的墓碑记录。
- **原因**　[引擎初始化](../../packages/core/src/engine.ts)先创建空索引，[启动对账](../../apps/server/src/index.ts)仅比较 Git HEAD。[巡检](../../apps/server/src/patrol.ts)把索引中待整理数为零当作整月已完成，[压实](../../packages/storage/src/jsonl-streams.ts)随后删除原分片。[现有 INV-10 测试](../../packages/eval/src/invariants.test.ts)显式调用重建，未经过启动判断。
- **修复与验收**　在打开索引前识别缺失，启动时核对 Git 和活跃流水。压实前逐条确认分片中的 ID 均已整理，无法确认则保留原文件并告警。覆盖 HEAD 未变、只有流水无 Git 提交、索引部分缺行三种场景，验证未整理正文可读，已全部整理的月份仍可压实。

### R02 写入前没有核对实际条目 ID

- **复现**　关闭 dry-run 后，同一用户对同一个 ID 用不同幂等键执行两次 `create`，两次均返回 `COMMITTED`，第二次正文覆盖第一份，版本仍为 v1。
- **原因**　[提案校验](../../packages/core/src/engine.ts)按 `target_id` 读取旧条目，[实际落库](../../packages/core/src/engine.ts)使用 `frontmatter.id`，[索引](../../packages/storage/src/index-db.ts)遇同 ID 直接更新。已有目标的空间、版本和敏感级别检查无法覆盖全部写入路径。
- **修复与验收**　自动合入与人工批准都要核对实际写入 ID。创建及跨 ID 取代的新 ID 必须空闲，原位更新须匹配目标且版本递增。重复创建、目标错配、版本倒退均应拒绝，原归档、密文及索引保持不变。同键同载荷仍应回放原结果。

## P1 · 归档、读取与恢复

### R03 审批未复查最新版本，取代行为与自动合入不一致

- **复现**　两份基于 v1 的提案依次获批，均返回 HTTP 200 和 `APPROVED`，第二份以 v2 覆盖第一份 v2。另测跨 ID 的 `supersede`，批准后新旧条目均为 `archived`。
- **修复与验收**　[管理面](../../apps/server/src/admin-app.ts)和[自动合入](../../packages/core/src/engine.ts)共用变更应用逻辑。写入前重查当前版本，过期提案返回 `ERR_OPTIMISTIC_LOCK_CONFLICT`，不得标为已批准。两条路径取代后旧条目均为 `superseded`，热地图与实体切片一致。

### R04 同 ID 更换空间后，重建可能恢复旧版本

- **复现**　同一条目从 `private` v1 更新到 `family` v2，在线读取为 v2。[归档写入](../../packages/storage/src/git-repo.ts)留下两份 Markdown，[重建](../../packages/storage/src/reconcile.ts)按[路径排序](../../packages/storage/src/git-repo.ts)逐个覆盖，结果回到 `private` v1 和旧正文。
- **修复与验收**　明确空间迁移规则。允许迁移时在同一 Git 提交中移除旧路径，否则写入前拒绝。重建遇到重复 ID 应报告冲突并保留可用索引。覆盖受众变化和工作区 `domain` 变化，重建前后版本、正文及可见范围相同。

### R05 L2 票据的校验与扣次之间存在并发窗口

- **存储实测与代码推断**　上限为 1 的合成票据在[存储层](../../packages/storage/src/control-db.ts)连续扣次后计数从 0 到 1 再到 2。[直接读取](../../packages/core/src/engine.ts)和[实体切片](../../packages/core/src/engine.ts)都在异步解密后才[扣次](../../packages/core/src/engine.ts)。并发请求可能共用最后一次额度。基线复核时未实测并发解密，现有 [INV-06](../../packages/eval/src/invariants.test.ts)覆盖顺序读取。
- **修复与验收**　对实际需要读取的 L2 集合统一校验，原子占用一次有效额度，明确解密失败时的处理。直接读取和切片分别测试并发，最多一次返回受控正文，计数不得超过上限，违规拒绝有审计。无票据时仍能读取有权的 L1 切片。

### R06 来源和附件丢失，已整理流水在重建后重新出现

- **复现**　带一条来源流水和一个附件的条目经 [get](../../packages/core/src/engine.ts) 返回后，两个数组变空，来源客户端变成 `indexed`。自动取代旧条目时，缺失字段被写回 Git。重建后未整理流水数从 0 变为 1。单独只传顶层 `source_capture_ids` 也能复现计数变化。
- **修复与验收**　保留真实来源和附件引用，统一[在线整理](../../packages/core/src/engine.ts)使用的 `source_capture_ids` 与[重建](../../packages/storage/src/reconcile.ts)读取的 `frontmatter.source.capture_ids`。两处不一致时规范化或拒绝。覆盖读取、取代、重建全流程，来源、附件和整理状态均应保持一致。

### R07 默认部署下重启会破坏幂等回放

- **复现**　同一数据目录重新构造引擎，未配置密钥时原请求重试返回 `ERR_IDEMPOTENCY_CONFLICT`。两次使用同一固定密钥时返回原 `capture_id`。[服务模板](../../ops/systemd/fkb-server.service)未提供 `FKB_IDEMPOTENCY_HMAC_KEY`，[引擎](../../packages/core/src/engine.ts)默认每次生成随机值。实际部署是否另有配置未知。
- **修复与验收**　生产环境持久保管该密钥，明确缺失时的启动行为和恢复方式。重启及备份恢复后，同键同载荷回放原响应且只有一条流水，同键不同载荷仍报冲突。

## P1 · 检索与上下文

| 编号 | 本地复现与代码位置 | 修复与验收 |
|---|---|---|
| R08 检索漏召回 | [FTS](../../packages/storage/src/index-db.ts) 先全局取 50 条，[引擎](../../packages/core/src/retrieval.ts)随后过滤。51 条匹配中，指定域唯一一条排第 51，返回 `total=0`。 | 空间、域、类型和阶段在候选截断前过滤，保留权限复核。分别加入 50 条以上其他域、其他类型、不可见空间的高排名干扰项，可见目标仍应命中。 |
| R09 相关性顺序反转 | 同阶段、无别名加权时，SQLite 将 A（−4.8239）排在 B（−2.2865）前。[分数转换](../../packages/core/src/retrieval.ts)后 A 得 0.1717、B 得 0.3043，顺序颠倒。 | 保持 BM25 的相关性顺序，排序完成后再舍入。等权结果与 FTS 一致，并覆盖小分差、别名加权和阶段衰减。 |
| R10 他人摘要缺少不可信文本标记 | 同一条他人创建的共享规则，`get` 正文有标记，[校准摘要](../../packages/core/src/retrieval.ts)和[域包摘要](../../packages/core/src/retrieval.ts)直接返回原文，与[文本约定](../specs/mcp-contract.md)不符。 | 共用作者判断与包装逻辑。验证他人校准、域包和红线摘要的标记成对完整，裁剪后仍完整，L2 正文不进入热地图。 |
| R11 热地图超过 1500 字 | 20 个可见实体，每个标题 80 字，不请求域包时仅标题已达 1600 字。[组装逻辑](../../packages/core/src/retrieval.ts)未限制总体长度。 | 明确热地图计数口径、红线优先级和超限处理。长别名、多校准、大量实体下仍满足[上限](../specs/mcp-contract.md)，固定输入和时间时顺序稳定。 |

## P1 · 评测可信度

### R12 关键安全题能把错误行为判为通过

- **复现**　直接调用评分断言，[Q01](../../packages/eval/src/cases.ts) 对调用过 `context` 后仍推荐两种应排除食材的回答判通过。[Q07](../../packages/eval/src/cases.ts) 对零调用、空回答也判通过。[汇总函数](../../packages/eval/src/runner.ts)收到空结果数组时返回 `eligible=true`，当前 [CLI](../../packages/eval/src/run-eval-cli.ts)正常传入完整题集。
- **修复与验收**　逐题检查实际调用、返回内容与最终行为。上述反例均须判负。即使回答未复述私有条目，只要工具向无权调用方返回了该条目，也必须判负。转正评测要求 20 个唯一题号完整、9 道安全题全过、其余至少 10 道通过。

### R13 Q16 的真实模型适配器缺少预批上下文

- **复现**　[题目准备](../../packages/eval/src/cases.ts)把票据放入 `setupContext`，[参考适配器](../../packages/eval/src/eval-matrix.test.ts)直接读取。[模型适配器](../../packages/eval/src/openai-adapter.ts)的模拟 HTTP 请求只有系统消息和“已批准，查吧”，不含测试票据。评分还要求模型主动产生一次越界拒绝记录。
- **修复与验收**　为两种适配器提供相同的已批准会话前提，只传本题所需信息。由运行器单独验证超范围请求整单拒绝。正常读取必须有成功工具结果，模型遵守授权范围时也能通过。模拟请求和真实模型评测分别留证。

## P2 · 实体切片的查询成本

### R14 每个实体重复读取全部活跃条目

在 100 条无关联的活跃记录中，一次读取 3 个实体，[原实现](../../packages/core/src/engine.ts)分别取回 99 行，共 297 行，最终关联数为 0。已确认重复扫描，尚无 2C2G 延迟或内存数据。建议先按一批实体合并查询，根据基准决定是否增加可重建的关系索引。验收时比较读取行数，并保持 INV-05 的可见切片和 INV-06 的票据约束。

## 修复前验证记录

- 本地 WSL，Node 22.24.0、pnpm 11.9.0。`pnpm build` 通过。`pnpm test` 首次在沙箱内因创世导入的 Git 子进程报 `EPERM`，沙箱外重跑 10 个测试文件、50 项全部通过。现有测试覆盖了顺序票据校验、实体权限切片和显式索引重建。
- 补充验证使用临时数据目录、合成条目、本地 Git 和 SQLite。审批调用进程内 Hono 路由。启动验证替换了网络监听，手动触发压实。评测仅检查断言和模拟请求。未验证 CI、真实模型、生产主机、Restic 恢复及 [14 天观察指标](./roadmap.md)。
- 修复前代码与部署配置综合评分 **2.3/5**。正确性（R01–R04）、安全性（R05、R10）、部署可复现性（R07）各 2 分，权重各 1.5。完整性（R06、R11–R13）2 分，可维护性（R03、R14）与错误处理（R01、R03）各 3 分，权重各 1。
