# Step 1 执行计划：底座（Schema + Crypto + Storage）

> **目标**：在不依赖网络与 HTTP 宿主的前提下，完成契约层、加解密/拒止层与三态存储底座，支持删除 `index.sqlite` 无损重建（INV-10 前置）。

## 交付清单与状态

### 1. `@fkb/schema`（零 IO 契约层）
- [x] `EntryFrontmatterSchema`（含 `frozen` 阶段、带时区时间校验、`L3_POINTER` / `goal` 判别 `ext` 校验与默认值回填）
- [ ] 错误码枚举与标准错误结构（`ERR_L3_RAW_FORBIDDEN`、`ERR_L2_TICKET_REQUIRED`、`ERR_VAULT_LOCKED`、`ERR_TICKET_SCOPE_VIOLATION`、`ERR_OPTIMISTIC_LOCK_CONFLICT`、`ERR_SPACE_FORBIDDEN` 等）
- [ ] 6 个 MCP 工具（`context`、`search`、`get`、`capture`、`propose`、`request_access`）的完整 Zod 入参与出参契约

### 2. `@fkb/crypto`（零业务安全层）
- [x] `VaultKeyring`（`age-encryption` 公钥常驻 `LOCKED` 可写、主口令 `scrypt` 保护、内存一次性异或掩码驻留、`lock()` 填零、Fail-Fast 配置校验）
- [x] `detectL3Violation`（`NFKC` 归一化、18 位身份证校验位、主流卡组织 BIN + 15–19 位 Luhn + 独立数字段滑动窗口防吞噬、P2 物流语境豁免与金融词反豁免、私钥/AK/Bearer 正则）

### 3. `@fkb/storage`（三态存储与索引底座）
- [x] `fts-segmenter`（`Intl.Segmenter('zh-CN')` 索引预分词 + 双引号防注入、去重与 24 词元上限查询构造）
- [ ] `control.sqlite` 与 `index.sqlite` 初始化迁移器（严格按 [storage-schema.md](../specs/storage-schema.md) DDL，强制 L2 `body_plain`/`ext_json` 为 `NULL`）
- [ ] 本地 Git 归档事务封装（L1 Markdown / L2 存根读写、原子 commit、Trailer 打标 `FKB-Batch-Id`、逆序 `revert`）
- [ ] `vault_l2` 密文区读写封装（`archived/*.sealed` 与 `quarantine/*.sealed` 原子写盘）
- [ ] 月分片 JSONL 追加器与压实器（`captures-YYYY-MM.jsonl` → `.tombstone.jsonl`，以及哈希链 `audit-YYYY-MM.jsonl`）
- [ ] CAS 附件存储（SHA-256 分片落盘与幂等去重）
- [ ] `reconcile / rebuildIndex`（删 `index.sqlite` 后从 Git + `vault_l2` 存根 + 未整理流水完整重建 `entries_meta`、`entries_fts`、`captures_recent`，不影响 `control.sqlite`）

## 阶段验收门槛

1. `pnpm clean && pnpm typecheck && pnpm test` 全绿。
2. 单元测试覆盖：L2 落库后 `index.sqlite` 二进制零明文、并发/重复 CAS 去重、JSONL 跨月分片与墓碑压实、删 `index.sqlite` 后 `rebuildIndex` 结果与删除前 100% 一致。
