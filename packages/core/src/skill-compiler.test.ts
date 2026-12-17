import { describe, expect, it } from 'vitest';
import {
  compileCanonicalSkill,
  parseSkillCapabilitiesBits,
  resolveSkillVariantForClient,
  type SkillVariant,
} from './skill-compiler.js';

const SAMPLE_CANONICAL = `# FKB Skill
通用召回纪律。
<!-- [RESIDENT_L2_BEGIN] -->
常驻L2：直接 get(ids)，锁态提示去 :8788 解锁。
<!-- [RESIDENT_L2_END] -->
<!-- [DAILY_STEWARD_L2_TICKET_BEGIN] -->
普通/整理按需申票：调 request_access(mode:"consume") 后停机。
<!-- [DAILY_STEWARD_L2_TICKET_END] -->
<!-- [STEWARD_ONLY_L2_BEGIN] -->
整理端专用：修改既有 L2 申请 mode:"curate" 票据。
<!-- [STEWARD_ONLY_L2_END] -->
<!-- [STEWARD_EXTENSION_BEGIN] -->
整理扩展：盘点未归档流水与观察条目。
<!-- [STEWARD_EXTENSION_END] -->
<!-- [ARBITER_EXTENSION_BEGIN] -->
审批扩展：模式 A 单次汇总确认，模式 B TOTP；无常驻读时禁盲批 L2。
<!-- [ARBITER_EXTENSION_END] -->
`;

describe('skill-compiler (v1.8 8 capability combinations)', () => {
  const matrix: Array<{
    bits: string;
    variant: SkillVariant;
    resident: boolean;
    dailyTicket: boolean;
    stewardOnlyL2: boolean;
    stewardExt: boolean;
    arbiterExt: boolean;
  }> = [
    { bits: '000', variant: 'daily', resident: false, dailyTicket: true, stewardOnlyL2: false, stewardExt: false, arbiterExt: false },
    { bits: '001', variant: 'daily', resident: true, dailyTicket: false, stewardOnlyL2: false, stewardExt: false, arbiterExt: false },
    { bits: '010', variant: 'arbiter', resident: false, dailyTicket: false, stewardOnlyL2: false, stewardExt: false, arbiterExt: true },
    { bits: '011', variant: 'arbiter', resident: true, dailyTicket: false, stewardOnlyL2: false, stewardExt: false, arbiterExt: true },
    { bits: '100', variant: 'steward', resident: false, dailyTicket: true, stewardOnlyL2: true, stewardExt: true, arbiterExt: false },
    { bits: '101', variant: 'steward', resident: true, dailyTicket: false, stewardOnlyL2: false, stewardExt: true, arbiterExt: false },
    { bits: '110', variant: 'arbiter', resident: false, dailyTicket: false, stewardOnlyL2: false, stewardExt: true, arbiterExt: true },
    { bits: '111', variant: 'arbiter', resident: true, dailyTicket: false, stewardOnlyL2: false, stewardExt: true, arbiterExt: true },
  ];

  for (const row of matrix) {
    it(`compiles capabilities ${row.bits} (${row.variant}) accurately`, () => {
      const caps = parseSkillCapabilitiesBits(row.bits);
      expect(resolveSkillVariantForClient(caps)).toBe(row.variant);
      const compiled = compileCanonicalSkill(SAMPLE_CANONICAL, row.variant, caps);

      expect(compiled.includes('常驻L2：')).toBe(row.resident);
      expect(compiled.includes('普通/整理按需申票：')).toBe(row.dailyTicket);
      expect(compiled.includes('整理端专用：')).toBe(row.stewardOnlyL2);
      expect(compiled.includes('整理扩展：')).toBe(row.stewardExt);
      expect(compiled.includes('审批扩展：')).toBe(row.arbiterExt);
      expect(compiled).not.toMatch(/<!--\s*\[[A-Z0-9_]+_(?:BEGIN|END)\]/);
    });
  }

  it('rejects mismatched variant/capabilities, unknown variants, invalid bits, and preserves empty string', () => {
    expect(compileCanonicalSkill('', 'daily')).toBe('');
    expect(compileCanonicalSkill('', 'arbiter')).toBe('');
    expect(() => compileCanonicalSkill(SAMPLE_CANONICAL, 'daily', parseSkillCapabilitiesBits('100'))).toThrow(/does not match/);
    expect(() => compileCanonicalSkill(SAMPLE_CANONICAL, 'steward', parseSkillCapabilitiesBits('111'))).toThrow(/does not match/);
    expect(() => compileCanonicalSkill(SAMPLE_CANONICAL, 'arbiter', parseSkillCapabilitiesBits('001'))).toThrow(/does not match/);
    expect(() => parseSkillCapabilitiesBits('10')).toThrow(/3 binary digits/);
    expect(() => parseSkillCapabilitiesBits('102')).toThrow(/3 binary digits/);
    expect(() => compileCanonicalSkill(SAMPLE_CANONICAL, 'unknown' as SkillVariant)).toThrow(/Unknown skill variant/);
  });
});
