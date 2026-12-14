import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { parseEntryMarkdown, type IndexDatabase } from '@fkb/storage';

export interface DiskLeakScanOptions {
  /** Skip files ending with any of these suffixes (e.g. ['.sealed'] when scanning for L2 plaintext leaks). */
  ignoreSuffixes?: string[];
  /** 对短数字仅扫描持久化内容，数据库使用当前只读查询结果。 */
  contentOnly?: { databases: readonly Pick<IndexDatabase, 'db'>[] };
}

/**
 * 默认逐字节扫描沙箱全部文件；contentOnly 为短金额启用内容字段扫描。
 * 内容字段模式须与完整正文/特征的全盘扫描一起使用。
 */
export function assertZeroDiskLeak(
  sandboxDir: string,
  forbidden: string[],
  opts?: DiskLeakScanOptions,
): void {
  const ignoreSuffixes = opts?.ignoreSuffixes ?? [];

  const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) return walk(full);
      return [full];
    });

  const failIfContains = (value: string, location: string) => {
    for (const needle of forbidden) {
      if (value.includes(needle)) throw new Error(`CRITICAL_DISK_LEAK: ${location} contains forbidden plaintext "${needle}"`);
    }
  };
  const visitContent = (value: unknown, location: string, key = '', metadata = true, vaultConfig = false): void => {
    if (Array.isArray(value)) { value.forEach((child, i) => visitContent(child, `${location}[${i}]`, key, metadata, vaultConfig)); return; }
    if (value && typeof value === 'object') {
      for (const [childKey, child] of Object.entries(value)) visitContent(child, `${location}.${childKey}`, childKey, metadata, vaultConfig);
      return;
    }
    if (value === null || value === undefined) return;
    const text = String(value);
    // 只按字段职责排除标识/密码学元数据；正文即使恰好长得像哈希也必须扫描。
    if (metadata && /^(?:hash|prev_hash|sha256|req_hash|secret_hash|git_commit_sha|commit_sha)$/u.test(key) && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/iu.test(text)) return;
    if (metadata && /^(?:id|.*_id|.*_ids|.*_ids_json)$/u.test(key) && /^[0-9A-HJKMNP-TV-Z]{26}$/u.test(text)) return;
    if (vaultConfig && ((key === 'recipient' && text.startsWith('age1')) || (key === 'armored_identity' && text.startsWith('-----BEGIN AGE ENCRYPTED FILE-----')))) return;
    if (metadata && key === 'sealed_detail' && text.startsWith('-----BEGIN AGE ENCRYPTED FILE-----')) return;
    if (metadata && key === 'payload_ref' && /(?:^|\/)vault_l2\/(?:quarantine|archived)\/[0-9A-HJKMNP-TV-Z]{26}\.sealed$/u.test(text)) return;
    if (key.endsWith('_json')) {
      let decoded: unknown;
      try { decoded = JSON.parse(text); } catch { failIfContains(text, location); return; }
      visitContent(decoded, location, key.slice(0, -5), metadata && key !== 'ext_json', vaultConfig);
      return;
    }
    failIfContains(text, location);
  };

  const databases = opts?.contentOnly?.databases ?? [];
  if (opts?.contentOnly) {
    for (const { db } of databases) {
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
      for (const { name } of tables) {
        // FTS 影子表存储编码块；扫描公开的 FTS 内容列，避免将编码/索引当正文。
        if (name.startsWith('sqlite_') || name.startsWith('entries_fts_')) continue;
        const rows = db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all() as Array<Record<string, unknown>>;
        for (const [i, row] of rows.entries()) {
          for (const [key, value] of Object.entries(row)) {
            if (name === 'system_state' && key === 'value' &&
              ['idempotency_key_check', 'last_reconciled_git_head'].includes(String(row['key'])) && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/iu.test(String(value))) continue;
            if (name === 'system_state' && key === 'value' && row['key'] === 'last_archive_transaction' &&
              /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu.test(String(value))) continue;
            visitContent(value, `${db.name}:${name}[${i}].${key}`, key);
          }
        }
      }
    }
  }

  for (const file of walk(sandboxDir)) {
    if (ignoreSuffixes.some((suffix) => file.endsWith(suffix))) {
      continue;
    }
    const raw = readFileSync(file);
    if (opts?.contentOnly) {
      const rel = relative(sandboxDir, file);
      if (rel.split('/').includes('.git') || databases.some(({ db }) => [db.name, `${db.name}-wal`, `${db.name}-shm`].includes(file))) continue;
      const text = raw.toString('utf8');
      if (rel === 'config/idempotency.key' && /^[a-f0-9]{64}$/iu.test(text.trim())) continue;
      if (file.endsWith('.json') || file.endsWith('.jsonl')) {
        let records: unknown[];
        try { records = file.endsWith('.jsonl') ? text.split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line)) : [JSON.parse(text)]; }
        catch { failIfContains(text, file); continue; }
        records.forEach((record) => visitContent(record, file, '', true, rel === 'config/vault.json'));
      } else if (file.endsWith('.md')) {
        let entry: ReturnType<typeof parseEntryMarkdown>;
        try { entry = parseEntryMarkdown(text); } catch { failIfContains(text, file); continue; }
        visitContent(entry.frontmatter, file);
        failIfContains(entry.body, file);
      } else {
        failIfContains(text, file);
      }
      continue;
    }
    for (const needle of forbidden) {
      if (raw.includes(Buffer.from(needle, 'utf8'))) {
        throw new Error(`CRITICAL_DISK_LEAK: ${file} contains forbidden plaintext "${needle}"`);
      }
    }
  }
}
