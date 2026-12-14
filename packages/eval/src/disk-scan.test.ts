import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { assertZeroDiskLeak } from './disk-scan.js';
import { seedSandboxFixture } from './fixtures/seed-data.js';

const tempDirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'fkb-leak-scan-'));
  tempDirs.push(dir);
  return dir;
};
const shortScan = { ignoreSuffixes: ['.sealed'], contentOnly: { databases: [] } };
afterEach(() => { for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe('短金额内容扫描与全盘特征扫描', () => {
  it('短金额忽略随机密钥、哈希与 Git 字节中的偶然碰撞', () => {
    const dir = tempDir();
    mkdirSync(join(dir, 'config'));
    mkdirSync(join(dir, '.git'));
    const hash = `${'a'.repeat(30)}9500${'b'.repeat(30)}`;
    writeFileSync(join(dir, 'config', 'idempotency.key'), hash);
    writeFileSync(join(dir, 'config', 'vault.json'), JSON.stringify({ recipient: `age1${hash}`, armored_identity: '-----BEGIN AGE ENCRYPTED FILE-----\n9500\n-----END AGE ENCRYPTED FILE-----' }));
    writeFileSync(join(dir, '.git', 'index'), 'opaque 18000');
    writeFileSync(join(dir, 'audit.jsonl'), JSON.stringify({ hash, prev_hash: hash, result: 'PENDING' }));
    expect(() => assertZeroDiskLeak(dir, ['9500', '18000'], shortScan)).not.toThrow();
    // 长特征继续覆盖相同文件，不能因为排除元数据而削弱原始全盘扫描。
    expect(() => assertZeroDiskLeak(dir, [hash])).toThrow('CRITICAL_DISK_LEAK');
    expect(() => assertZeroDiskLeak(dir, ['opaque 18000'])).toThrow('CRITICAL_DISK_LEAK');
  });

  it.each([
    ['entry.md', '---\nstub_title: 二期款\n---\n18000'],
    ['capture.jsonl', '{"content":"9500","sha256":"irrelevant"}'],
    ['response.json', '{"response_json":"{\\"message\\":\\"18000\\"}"}'],
    ['application.log', 'unexpected amount: 9500'],
    ['audit.jsonl', '{"detail":{"amount":18000}}'],
    ['response.json', '{"response_json":"9500"}'],
  ])('内容字段泄漏不能由缺少金额语境或文件名豁免：%s', (name, text) => {
    const dir = tempDir();
    writeFileSync(join(dir, name), text);
    expect(() => assertZeroDiskLeak(dir, ['9500', '18000'], shortScan)).toThrow('CRITICAL_DISK_LEAK');
  });

  it('SQLite 正文、扩展、FTS、幂等响应和审批摘要中的短金额均不能漏检', async () => {
    const dir = tempDir();
    const { engine, keyring } = await seedSandboxFixture(dir);
    const opts = { ignoreSuffixes: ['.sealed'], contentOnly: { databases: [engine.indexDb, engine.controlDb] } };
    try {
      // 使用临时内容表覆盖未知表，不能靠固定表白名单漏掉新增持久化字段。
      engine.controlDb.db.exec('CREATE TABLE leak_probe (req_hash TEXT, body_plain TEXT, ext_json TEXT, response_json TEXT, new_summary_line TEXT)');
      for (const field of ['body_plain', 'ext_json', 'response_json', 'new_summary_line']) {
        engine.controlDb.db.prepare(`INSERT INTO leak_probe (${field}) VALUES (?)`).run(field.endsWith('_json') ? '{"amount":9500}' : '18000');
        expect(() => assertZeroDiskLeak(dir, ['9500', '18000'], opts), field).toThrow('CRITICAL_DISK_LEAK');
        engine.controlDb.db.exec('DELETE FROM leak_probe');
      }
      engine.controlDb.db.prepare('INSERT INTO leak_probe (req_hash) VALUES (?)').run(`${'a'.repeat(30)}9500${'b'.repeat(30)}`);
      engine.controlDb.setState('last_archive_transaction', '95000000-0000-4000-8000-000000000000');
      expect(() => assertZeroDiskLeak(dir, ['9500', '18000'], opts)).not.toThrow();
      engine.controlDb.db.prepare('INSERT INTO leak_probe (body_plain) VALUES (?)').run(`${'a'.repeat(30)}9500${'b'.repeat(30)}`);
      expect(() => assertZeroDiskLeak(dir, ['9500', '18000'], opts)).toThrow('CRITICAL_DISK_LEAK');
      engine.controlDb.db.exec('DELETE FROM leak_probe WHERE body_plain IS NOT NULL');
      engine.indexDb.db.prepare('UPDATE entries_fts SET body_plain = ?').run('18000');
      expect(() => assertZeroDiskLeak(dir, ['9500', '18000'], opts)).toThrow('CRITICAL_DISK_LEAK');
    } finally { engine.close(); keyring.lock(); }
  });
});
