# Runbook：配额熔断、整批回滚与告警处置（P5）

## 1. 监控告警触发条件

服务端守护任务经境内 Webhook（飞书 / 企微 / Bark）发送以下告警（**只催办告警，永不自动批驳**）：
- **管家失联**：`system_state.last_steward_sync_at` 超过 48 小时未更新。
- **队列积压**：`proposals_queue` 中 `PENDING` 数量 > 15 条，或最老一条 > 7 天。
- **流水压实受阻**（`CAPTURE_COMPACTION_BLOCKED`）说明索引缺少分片记录。保留原分片，按[停服重建流程](./backup-and-restore.md)核对并修复。
- **L3 指针到期预警**：`L3_POINTER` 条目进入 `expires_at - alert_days_before` 窗口。
- **管家配额熔断（P5）**：`can_curate` 凭证单批自动合入 > 8 条，或 24 小时累计 > 12 条，触发 `QUOTA_CIRCUIT_BREAK`。

## 2. 管家异常批次一键回滚

若发现管家在夜间自动合入异常批次：
1. 通过 SSH 隧道打开管理面 `http://127.0.0.1:8788`。
2. 在批次审计视图按 `batch_id`（对应 Git Trailer `FKB-Batch-Id` 与 `auto_commit_batches` 表）定位目标批次。
3. 执行整批逆序回滚（`git revert` 逆序撤销 + 恢复原 `archived` 指针 + 清理 FTS/切片索引 + 写入审计哈希链）。若遇到后续手工修改导致的合并冲突，立即停批并转为人工处理。
4. 必要时在凭证管理页立即吊销异常凭证并重新签发。
