export type SkillVariant = 'daily' | 'steward' | 'arbiter';

export interface SkillCapabilities {
  can_curate: boolean;
  can_arbitrate: boolean;
  can_read_l2: boolean;
}

const DEFAULT_CAPABILITIES_BY_VARIANT: Record<SkillVariant, SkillCapabilities> = {
  daily: { can_curate: false, can_arbitrate: false, can_read_l2: false },
  steward: { can_curate: true, can_arbitrate: false, can_read_l2: false },
  arbiter: { can_curate: true, can_arbitrate: true, can_read_l2: true },
};

const CONDITIONAL_BLOCKS = [
  'STEWARD_EXTENSION',
  'ARBITER_EXTENSION',
  'RESIDENT_L2',
  'DAILY_STEWARD_L2_TICKET',
  'STEWARD_ONLY_L2',
] as const;

type ConditionalBlockName = (typeof CONDITIONAL_BLOCKS)[number];

/** 解析客户端三能力位对应的主 Skill 模板档位（v1.8 §4.2）。 */
export function resolveSkillVariantForClient(client: {
  can_curate?: boolean;
  can_arbitrate?: boolean;
  can_read_l2?: boolean;
}): SkillVariant {
  if (client.can_arbitrate) return 'arbiter';
  if (client.can_curate) return 'steward';
  return 'daily';
}

/** 将恰好 3 位二进制串（位序：can_curate / can_arbitrate / can_read_l2）解析为能力位对象。 */
export function parseSkillCapabilitiesBits(bits: string): SkillCapabilities {
  if (!/^[01]{3}$/.test(bits)) {
    throw new Error(`Invalid capabilities bits "${bits}": expected 3 binary digits (000..111)`);
  }
  return {
    can_curate: bits[0] === '1',
    can_arbitrate: bits[1] === '1',
    can_read_l2: bits[2] === '1',
  };
}

function stripOrKeepBlock(markdown: string, name: ConditionalBlockName, keep: boolean): string {
  const fullBlockRe = new RegExp(
    `<!--\\s*\\[${name}_BEGIN\\][^>]*-->[\\s\\S]*?<!--\\s*\\[${name}_END\\]\\s*-->\\n?`,
    'g',
  );
  if (!keep) {
    return markdown.replace(fullBlockRe, '');
  }
  const markerRe = new RegExp(
    `<!--\\s*\\[${name}_(?:BEGIN|END)\\][^>]*-->\\n?`,
    'g',
  );
  return markdown.replace(markerRe, '');
}

/**
 * 将 Canonical Skill 母版按主模板与三能力位裁剪编译为客户端专用 Skill（零 IO 纯函数）。
 * - 若输入为空字符串 `''`，原样透传 `''`（兼容合成评测夹具）；
 * - 若显式传入 `capabilities` 且与 `variant` 主模板不匹配，立即抛错拒绝。
 */
export function compileCanonicalSkill(
  canonicalMarkdown: string,
  variant: SkillVariant,
  capabilities?: SkillCapabilities,
): string {
  if (variant !== 'daily' && variant !== 'steward' && variant !== 'arbiter') {
    throw new Error(`Unknown skill variant "${String(variant)}"`);
  }
  const effectiveCaps: SkillCapabilities = capabilities
    ? {
        can_curate: Boolean(capabilities.can_curate),
        can_arbitrate: Boolean(capabilities.can_arbitrate),
        can_read_l2: Boolean(capabilities.can_read_l2),
      }
    : DEFAULT_CAPABILITIES_BY_VARIANT[variant];

  const expectedVariant = resolveSkillVariantForClient(effectiveCaps);
  if (expectedVariant !== variant) {
    const bits = `${effectiveCaps.can_curate ? 1 : 0}${effectiveCaps.can_arbitrate ? 1 : 0}${effectiveCaps.can_read_l2 ? 1 : 0}`;
    throw new Error(
      `Skill variant "${variant}" does not match capabilities "${bits}" (expected "${expectedVariant}")`,
    );
  }

  if (canonicalMarkdown === '') {
    return '';
  }

  const keepStewardExt = effectiveCaps.can_curate;
  const keepArbiterExt = effectiveCaps.can_arbitrate;
  const keepResidentL2 = effectiveCaps.can_read_l2;
  const keepDailyStewardTicket = !effectiveCaps.can_read_l2 && !effectiveCaps.can_arbitrate;
  const keepStewardOnlyL2 =
    effectiveCaps.can_curate && !effectiveCaps.can_read_l2 && !effectiveCaps.can_arbitrate;

  let out = canonicalMarkdown;
  out = stripOrKeepBlock(out, 'STEWARD_EXTENSION', keepStewardExt);
  out = stripOrKeepBlock(out, 'ARBITER_EXTENSION', keepArbiterExt);
  out = stripOrKeepBlock(out, 'RESIDENT_L2', keepResidentL2);
  out = stripOrKeepBlock(out, 'DAILY_STEWARD_L2_TICKET', keepDailyStewardTicket);
  out = stripOrKeepBlock(out, 'STEWARD_ONLY_L2', keepStewardOnlyL2);

  return `${out.replace(/\n{3,}/g, '\n\n').trim()}\n`;
}
