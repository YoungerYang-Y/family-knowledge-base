# 架构决策记录（ADR）

本目录记录所有影响系统边界、安全模型或技术选型的重大决策。遵循 **Append-only** 原则：已生效的 ADR 不直接改写结论；如需推翻或修订，请新建下一编号的 ADR，并在旧 ADR 头部标注 `Superseded by ADR-XXXX`。

## 索引

| 编号 | 标题 | 状态 | 日期 |
|---|---|---|---|
| [0001](./0001-core-architecture-baseline.md) | 核心架构基线与五条不可逾越红线 | Accepted | 2026-12-13 |
| [0002](./0002-steward-arbitration-and-l2-residency.md) | 管理员大管家显式能力分级、四级人机授权与常驻 L2 读演进 | Accepted | 2026-12-17 |

## 新建 ADR 模板

文件命名：`NNNN-short-kebab-title.md`

```markdown
# ADR-NNNN：决策标题

- 状态：Proposed | Accepted | Superseded by ADR-XXXX
- 日期：YYYY-MM-DD

## 背景
需要解决什么问题？有哪些约束？

## 决策
明确选择了什么方案，以及明确**不做**什么。

## 后果与权衡
正面收益、代价、以及未来重新评估的触发条件。
```
