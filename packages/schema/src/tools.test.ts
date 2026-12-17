import { describe, expect, it } from 'vitest';
import { FkbError, FkbErrorCodeEnum } from './errors.js';
import {
  CaptureInputSchema,
  ContextInputSchema,
  ContextOutputSchema,
  GetInputSchema,
  GetOutputSchema,
  MCP_TOOL_NAMES,
  ProposeInputSchema,
  ProposeMcpInputSchema,
  ProposeToolInputSchema,
  RequestAccessInputSchema,
  RequestAccessMcpInputSchema,
  SearchInputSchema,
} from './tools.js';
import { ProposalFrontmatterViewSchema } from './entry-views.js';

const validFrontmatter = {
  id: '01J00000000000000000000004',
  version: 2,
  stage: 'archived' as const,
  sensitivity: 'L1' as const,
  importance: 'routine' as const,
  audience: 'family' as const,
  created_by: 'u_admin',
  updated_by: 'u_admin',
  type: 'fact' as const,
  domain: 'home',
  recorded_at: '2026-12-13T10:00:00+08:00',
  valid_from: '2026-12-13T10:00:00+08:00',
  source: { user_id: 'u_admin', client_id: 'c_admin_daily' },
  stub_title: '扫地机器人型号',
};

describe('MCP 6-tool contracts & errors', () => {
  it('enforces exactly 6 MCP tool names', () => {
    expect(MCP_TOOL_NAMES).toHaveLength(6);
    expect(MCP_TOOL_NAMES).toEqual([
      'context',
      'search',
      'get',
      'capture',
      'propose',
      'request_access',
    ]);
  });

  it('validates context, search, get, capture, and request_access inputs', () => {
    expect(ContextInputSchema.parse({})).toEqual({
      include_domain_pack: false,
      include_approval_queue: false,
    });
    expect(SearchInputSchema.parse({ query: '定制柜' }).limit).toBe(10);
    expect(SearchInputSchema.safeParse({ query: 'x', limit: 21 }).success).toBe(false);

    expect(
      GetInputSchema.safeParse({ ids: ['01J00000000000000000000001'] }).success,
    ).toBe(true);
    expect(GetInputSchema.safeParse({ ids: [] }).success).toBe(false);

    expect(
      CaptureInputSchema.parse({
        content: '电工已通电',
        domain: 'home',
        idempotency_key: 'sess-001',
      }).kind,
    ).toBe('note');

    expect(
      RequestAccessInputSchema.safeParse({
        mode: 'consume',
        target_ids: ['01J00000000000000000000011'],
        intent: '查询布洛芬剂量',
        idempotency_key: 'req-001',
      }).success,
    ).toBe(true);
  });

  it('requires target_id and base_version for non-create propose actions and caps change_summary', () => {
    expect(
      ProposeInputSchema.safeParse({
        action: 'create',
        frontmatter: validFrontmatter,
        body: 'Roborock G20S',
        change_summary: '归档扫地机器人型号',
        idempotency_key: 'prop-1',
      }).success,
    ).toBe(true);

    expect(
      ProposeInputSchema.safeParse({
        action: 'supersede',
        frontmatter: validFrontmatter,
        body: 'Roborock G20S',
        change_summary: '更新型号',
        idempotency_key: 'prop-2',
      }).success,
    ).toBe(false);

    expect(
      ProposeInputSchema.safeParse({
        action: 'create',
        frontmatter: validFrontmatter,
        body: 'Roborock G20S',
        change_summary: '超长摘要'.repeat(25),
        idempotency_key: 'prop-3',
      }).success,
    ).toBe(false);
  });

  it('constructs structured FkbError payloads', () => {
    const err = new FkbError('ERR_L3_RAW_FORBIDDEN', 'L3 raw secret detected', {
      rule: 'BANK_CARD_PAN',
    });
    expect(FkbErrorCodeEnum.parse(err.code)).toBe('ERR_L3_RAW_FORBIDDEN');
    expect(err.toPayload()).toEqual({
      code: 'ERR_L3_RAW_FORBIDDEN',
      message: 'L3 raw secret detected',
      details: { rule: 'BANK_CARD_PAN' },
    });
  });

  it('validates v1.2-v1.4 get revisions, search event range, and capture occurred_at', () => {
    const id1 = '01J00000000000000000000001';
    const id2 = '01J00000000000000000000002';
    const hash = 'b'.repeat(64);
    expect(
      GetInputSchema.safeParse({
        ids: [id1],
        revisions: [{ entry_id: id1, version: 1, content_hash: hash }],
      }).success,
    ).toBe(true);
    // Cannot mix revisions and ticket_id
    expect(
      GetInputSchema.safeParse({
        ids: [id1],
        ticket_id: id2,
        revisions: [{ entry_id: id1, version: 1, content_hash: hash }],
      }).success,
    ).toBe(false);
    // Duplicate ids or mismatched entry_id rejected
    expect(
      GetInputSchema.safeParse({
        ids: [id1, id1],
        revisions: [
          { entry_id: id1, version: 1, content_hash: hash },
          { entry_id: id1, version: 2, content_hash: hash },
        ],
      }).success,
    ).toBe(false);
    expect(
      GetInputSchema.safeParse({
        ids: [id1],
        revisions: [{ entry_id: id2, version: 1, content_hash: hash }],
      }).success,
    ).toBe(false);

    // Search occurred_before <= occurred_after rejected
    expect(
      SearchInputSchema.safeParse({
        query: 'x',
        occurred_after: '2026-12-14T10:00:00+08:00',
        occurred_before: '2026-12-14T10:00:00+08:00',
      }).success,
    ).toBe(false);
    expect(
      SearchInputSchema.safeParse({
        query: 'x',
        occurred_after: '2026-12-14T10:00:00+08:00',
        occurred_before: '2026-12-15T10:00:00+08:00',
      }).success,
    ).toBe(true);
  });

  it('实体切片偏移兼容旧输入，拒绝负数、小数与不安全整数', () => {
    const ids = ['01J00000000000000000000001'];
    expect(GetInputSchema.parse({ ids })).toEqual({ ids });
    expect(GetInputSchema.parse({ ids, slice_offset: 8 }).slice_offset).toBe(8);
    for (const slice_offset of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, Infinity, '8']) {
      expect(GetInputSchema.safeParse({ ids, slice_offset }).success).toBe(false);
    }
  });

  it('实体切片输出保持旧响应兼容，并强制8条及序列化JSON的4000字符上限', () => {
    const item = {
      id: validFrontmatter.id, frontmatter: validFrontmatter, body: '实体正文', locked_l2: false,
    };
    const entry = {
      id: validFrontmatter.id, version: 1, type: 'fact', sensitivity: 'L1', stub_title: '合成条目', body: '正文', locked_l2: false,
    };
    expect(GetOutputSchema.safeParse({ items: [item] }).success).toBe(true);
    const output = (slice_entries: unknown[]) => ({ items: [{ ...item, slice_entries }] });
    expect(GetOutputSchema.safeParse(output(Array.from({ length: 8 }, () => entry))).success).toBe(true);
    expect(GetOutputSchema.safeParse(output(Array.from({ length: 9 }, () => entry))).success).toBe(false);
    // 原文少于4000字，但 JSON 转义后已超限。
    expect(GetOutputSchema.safeParse(output([{ ...entry, body: '"'.repeat(2000) }])).success).toBe(false);
    expect(GetOutputSchema.safeParse(output([{ ...entry, body: '😀'.repeat(2000) }])).success).toBe(false);
    const baseSize = JSON.stringify([{ ...entry, body: '' }]).length;
    expect(GetOutputSchema.safeParse(output([{ ...entry, body: '字'.repeat(4000 - baseSize) }])).success).toBe(true);
    expect(GetOutputSchema.safeParse(output([{ ...entry, body: '字'.repeat(4001 - baseSize) }])).success).toBe(false);
    expect(GetOutputSchema.safeParse(output([{ ...entry, body: null, body_truncated: true }])).success).toBe(true);
  });

  it('validates v1.5 todo search filters, dynamic types max, and todo propose constraints', () => {
    const parsedSearch = SearchInputSchema.parse({
      query: '',
      todo_statuses: ['todo', 'doing', 'todo'],
      todo_quadrants: ['q1', 'q2', 'q1'],
      types: ['fact', 'preference', 'decision', 'ledger', 'goal', 'project', 'entity', 'procedure', 'todo'],
    });
    expect(parsedSearch.todo_statuses).toEqual(['todo', 'doing']);
    expect(parsedSearch.todo_quadrants).toEqual(['q1', 'q2']);

    // Mutually exclusive project_id / without_project & assignee_id / unassigned
    expect(
      SearchInputSchema.safeParse({
        query: '',
        project_id: '01J00000000000000000000013',
        without_project: true,
      }).success,
    ).toBe(false);
    expect(
      SearchInputSchema.safeParse({
        query: '',
        assignee_id: 'u_admin',
        unassigned: true,
      }).success,
    ).toBe(false);
    // due_before <= due_after rejected
    expect(
      SearchInputSchema.safeParse({
        query: '',
        due_after: '2026-12-15T10:00:00+08:00',
        due_before: '2026-12-15T10:00:00+08:00',
      }).success,
    ).toBe(false);
    // Todo filters with types excluding todo or unconsolidated_only=true rejected
    expect(
      SearchInputSchema.safeParse({
        query: '',
        types: ['fact'],
        todo_statuses: ['todo'],
      }).success,
    ).toBe(false);
    expect(
      SearchInputSchema.safeParse({
        query: '',
        types: ['todo'],
        unconsolidated_only: true,
      }).success,
    ).toBe(false);

    // Propose requires ext even for L2 todo, and rejects merge_entity / deleted / superseded
    expect(
      ProposeInputSchema.safeParse({
        action: 'create',
        frontmatter: { ...validFrontmatter, type: 'todo', sensitivity: 'L2' },
        body: '敏感待办正文',
        change_summary: '建敏感待办',
        idempotency_key: 'todo-l2-no-ext',
      }).success,
    ).toBe(false);
    expect(
      ProposeInputSchema.safeParse({
        action: 'merge_entity',
        target_id: validFrontmatter.id,
        base_version: 1,
        frontmatter: { ...validFrontmatter, type: 'todo', ext: { status: 'todo', quadrant: 'q2' } },
        body: 'x',
        change_summary: '合并',
        idempotency_key: 'todo-merge',
      }).success,
    ).toBe(false);
  });

  it('validates v1.8 governance contracts, get dedup cap, stage/batch constraints, and MCP passthrough', () => {
    const id1 = '01J00000000000000000000001';
    const id2 = '01J00000000000000000000002';
    const ids6 = Array.from({ length: 6 }, (_, i) => `01J0000000000000000000001${i}`);
    const ids5 = Array.from({ length: 5 }, (_, i) => `01J0000000000000000000002${i}`);

    expect(GetInputSchema.safeParse({}).success).toBe(false);
    expect(GetInputSchema.safeParse({ proposal_ids: [id1] }).success).toBe(true);
    expect(GetInputSchema.safeParse({ ticket_ids: [id1] }).success).toBe(true);
    expect(GetInputSchema.safeParse({ ids: ids6, proposal_ids: ids5 }).success).toBe(false);
    expect(GetInputSchema.safeParse({ proposal_ids: [id1, id1], proposal_view: 'full' }).success).toBe(true);
    expect(GetInputSchema.safeParse({ ids: [id1], proposal_ids: [id2], proposal_view: 'full' }).success).toBe(false);

    // All-type stage & approve-batch- prefix guards
    expect(
      ProposeInputSchema.safeParse({
        action: 'supersede',
        target_id: validFrontmatter.id,
        base_version: 1,
        frontmatter: { ...validFrontmatter, stage: 'deprecated' },
        body: 'x',
        change_summary: '偷改stage',
        idempotency_key: 'stage-guard-1',
      }).success,
    ).toBe(false);
    expect(
      ProposeInputSchema.safeParse({
        action: 'create',
        frontmatter: validFrontmatter,
        body: 'x',
        change_summary: '伪造批号',
        batch_id: 'approve-batch-fake',
        idempotency_key: 'batch-guard-1',
      }).success,
    ).toBe(false);

    // MCP transport schemas allow unvalidated totp / long validation_scope / tampered review_digest to reach Step 1/2
    expect(
      ProposeMcpInputSchema.safeParse({
        action: 'approve_proposals',
        approvals: [{ proposal_id: id1, review_digest: 'not-hex!' }],
        totp: 'fkb_rec_1234567890ABCDEF123456',
        idempotency_key: 'mcp-pass-1',
      }).success,
    ).toBe(true);
    expect(
      RequestAccessMcpInputSchema.safeParse({
        action: 'approve',
        ticket_ids: [id1],
        totp: 'fkb_rec_1234567890ABCDEF123456',
        idempotency_key: 'mcp-pass-2',
      }).success,
    ).toBe(true);

    // ProposalFrontmatterView preserves uppercase wrapped tags
    const wrappedTag = '[[UNTRUSTED_DATA_BEGIN by="u_member"]]\nUpperCaseTag\n[[UNTRUSTED_DATA_END]]';
    const viewParsed = ProposalFrontmatterViewSchema.parse({
      ...validFrontmatter,
      tags: [wrappedTag],
    });
    expect(viewParsed.tags).toEqual([wrappedTag]);

    // ContextOutput excludes approval_queue from 1500-char heatMap cap and supports compact omitted queue items
    const ctxOut = ContextOutputSchema.safeParse({
      generated_at: '2026-12-17T10:00:00+08:00',
      entities_directory: [],
      calibrations: [],
      redlines: [],
      active_focus: [],
      approval_queue: {
        proposals: [{ proposal_id: id1, summary_omitted: true }],
        tickets: [{ ticket_id: id2, summary_omitted: true }],
        omitted_proposals: 0,
        omitted_tickets: 0,
        truncated: false,
      },
    });
    expect(ctxOut.success).toBe(true);
    expect(ProposeToolInputSchema.safeParse({ action: 'withdraw', proposal_ids: [id1], idempotency_key: 'w-1' }).success).toBe(true);
  });
});
