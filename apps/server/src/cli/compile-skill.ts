import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  compileCanonicalSkill,
  parseSkillCapabilitiesBits,
  resolveSkillVariantForClient,
  type SkillCapabilities,
  type SkillVariant,
} from '@fkb/core';

export {
  compileCanonicalSkill,
  parseSkillCapabilitiesBits,
  resolveSkillVariantForClient,
  type SkillCapabilities,
  type SkillVariant,
};

export function runCompileSkillCli(
  argv: string[],
  io: { stdout?: (s: string) => void } = {},
): { variant: SkillVariant; capabilities?: SkillCapabilities; compiled: string; outputPath?: string } {
  let variantRaw: string | undefined;
  let capabilitiesBits: string | undefined;
  let inputPath = resolve('ops/skill/SKILL.canonical.md');
  let outputPath = '';

  const takeValue = (flag: string, idx: number): string => {
    const next = argv[idx + 1];
    if (next === undefined || next.startsWith('--')) {
      throw new Error(`ERR_INVALID_ARGUMENT: missing value for ${flag}`);
    }
    return next;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--variant') {
      variantRaw = takeValue(arg, i++);
    } else if (arg === '--capabilities') {
      capabilitiesBits = takeValue(arg, i++);
    } else if (arg === '--in') {
      inputPath = resolve(takeValue(arg, i++));
    } else if (arg === '--out') {
      outputPath = resolve(takeValue(arg, i++));
    } else {
      throw new Error(`ERR_INVALID_ARGUMENT: unknown argument "${arg}"`);
    }
  }

  let capabilities: SkillCapabilities | undefined;
  if (capabilitiesBits !== undefined) {
    capabilities = parseSkillCapabilitiesBits(capabilitiesBits);
  }

  let variant: SkillVariant;
  if (variantRaw !== undefined) {
    if (variantRaw !== 'daily' && variantRaw !== 'steward' && variantRaw !== 'arbiter') {
      throw new Error(
        `ERR_INVALID_ARGUMENT: unknown --variant "${variantRaw}" (expected daily | steward | arbiter)`,
      );
    }
    variant = variantRaw;
  } else if (capabilities) {
    variant = resolveSkillVariantForClient(capabilities);
  } else {
    variant = 'daily';
  }

  const compiled = compileCanonicalSkill(readFileSync(inputPath, 'utf8'), variant, capabilities);
  if (outputPath) {
    writeFileSync(outputPath, compiled, 'utf8');
  } else {
    (io.stdout ?? ((s: string) => process.stdout.write(s)))(compiled);
  }
  return { variant, capabilities, compiled, ...(outputPath ? { outputPath } : {}) };
}

const isMainModule =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(resolve(process.argv[1]!)).href;

if (isMainModule) {
  try {
    runCompileSkillCli(process.argv.slice(2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
