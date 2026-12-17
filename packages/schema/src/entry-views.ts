import { z } from 'zod';
import {
  EntryFrontmatterBaseSchema,
  GoalExtSchema,
  L3PointerExtSchema,
  SafeActorIdSchema,
  TodoExtReadSchema,
} from './entry.js';

/** 供 get 输出校验使用：允许跨成员读取时对 todo ext.blocked_reason 包裹不可信边界后的长度。 */
export const EntryFrontmatterReadSchema = EntryFrontmatterBaseSchema.superRefine((data, ctx) => {
  if (data.audience === 'private' && !data.owner_id) {
    ctx.addIssue({
      code: 'custom',
      path: ['owner_id'],
      message: 'owner_id is required when audience is private',
    });
  }
  if (data.audience !== 'private' && data.owner_id !== undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['owner_id'],
      message: 'owner_id must be omitted unless audience is private',
    });
  }
  if (data.merged_into_id !== undefined) {
    if (data.type !== 'entity' || data.stage !== 'deprecated' || data.merged_into_id === data.id) {
      ctx.addIssue({
        code: 'custom',
        path: ['merged_into_id'],
        message: 'merged_into_id is only allowed on deprecated entity entries pointing to a different id',
      });
    }
  }
  if (data.type === 'todo' && (data.sensitivity !== 'L2' || data.ext !== undefined)) {
    const parsed = TodoExtReadSchema.safeParse(data.ext);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        ctx.addIssue({ code: 'custom', path: ['ext', ...issue.path], message: issue.message });
      }
    }
  } else if (data.sensitivity === 'L3_POINTER') {
    const parsed = L3PointerExtSchema.safeParse(data.ext);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        ctx.addIssue({ code: 'custom', path: ['ext', ...issue.path], message: issue.message });
      }
    }
  } else if (data.type === 'goal' && (data.sensitivity !== 'L2' || data.ext !== undefined)) {
    const parsed = GoalExtSchema.safeParse(data.ext);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        ctx.addIssue({ code: 'custom', path: ['ext', ...issue.path], message: issue.message });
      }
    }
  }
}).transform((data): z.infer<typeof EntryFrontmatterBaseSchema> => {
  if (data.type === 'todo' && (data.sensitivity !== 'L2' || data.ext !== undefined)) {
    return { ...data, ext: TodoExtReadSchema.parse(data.ext) };
  }
  if (data.sensitivity === 'L3_POINTER') {
    return { ...data, ext: L3PointerExtSchema.parse(data.ext) };
  }
  if (data.type === 'goal' && (data.sensitivity !== 'L2' || data.ext !== undefined)) {
    return { ...data, ext: GoalExtSchema.parse(data.ext) };
  }
  return data;
});
export type EntryFrontmatterRead = z.infer<typeof EntryFrontmatterReadSchema>;

/**
 * 独立于写入 Schema 的未决提案预览视图 Schema（v1.8 §3.2）：
 * - 允许全部自由文本保留完整的 `[[UNTRUSTED_DATA_BEGIN]]...[[UNTRUSTED_DATA_END]]` 包装标记；
 * - `tags[]` 包装后最长 160 字且禁止转小写；
 * - 开放 `ext` 保持递归清洗后的展示形态，不能直接作为写入载荷提交。
 */
export const ProposalFrontmatterViewSchema = EntryFrontmatterBaseSchema.extend({
  redline_l1_summary: z.string().max(320).optional(),
  scope: z.string().max(320).default('global'),
  source: z.object({
    user_id: SafeActorIdSchema,
    client_id: SafeActorIdSchema,
    capture_ids: z.array(z.ulid()).default([]),
    session_ref: z.string().optional(),
  }),
  aliases: z.array(z.string().min(1)).default([]),
  tags: z.array(z.string().min(1).max(160)).max(5).optional(),
  stub_title: z.string().min(1).max(320),
  ext: z.record(z.string(), z.unknown()).optional(),
});
export type ProposalFrontmatterView = z.infer<typeof ProposalFrontmatterViewSchema>;
