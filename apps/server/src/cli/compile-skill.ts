import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export type SkillVariant = 'daily' | 'steward';

const STEWARD_BLOCK_REGEX =
  /\n*<!--\s*\[STEWARD_EXTENSION_BEGIN\][\s\S]*?<!--\s*\[STEWARD_EXTENSION_END\]\s*-->\n*/g;
const STEWARD_MARKERS_REGEX =
  /<!--\s*\[STEWARD_EXTENSION_(?:BEGIN|END)\][^>]*-->\n?/g;

/**
 * Compiles ops/skill/SKILL.canonical.md into either:
 * - `daily`: strips Steward Section 6 for regular/coding/member credentials
 * - `steward`: keeps Section 6 and strips HTML comment markers
 */
export function compileCanonicalSkill(canonicalMarkdown: string, variant: SkillVariant): string {
  if (variant === 'daily') {
    return `${canonicalMarkdown.replace(STEWARD_BLOCK_REGEX, '\n').trim()}\n`;
  }
  return `${canonicalMarkdown.replace(STEWARD_MARKERS_REGEX, '').trim()}\n`;
}

const isMainModule =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(resolve(process.argv[1]!)).href;

if (isMainModule) {
  const args = process.argv.slice(2);
  let variant: SkillVariant = 'daily';
  let inputPath = resolve('ops/skill/SKILL.canonical.md');
  let outputPath = '';
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--variant' && (args[i + 1] === 'daily' || args[i + 1] === 'steward')) {
      variant = args[++i] as SkillVariant;
    } else if (args[i] === '--in' && args[i + 1]) {
      inputPath = resolve(args[++i]!);
    } else if (args[i] === '--out' && args[i + 1]) {
      outputPath = resolve(args[++i]!);
    }
  }
  const compiled = compileCanonicalSkill(readFileSync(inputPath, 'utf8'), variant);
  if (outputPath) {
    writeFileSync(outputPath, compiled, 'utf8');
  } else {
    process.stdout.write(compiled);
  }
}
