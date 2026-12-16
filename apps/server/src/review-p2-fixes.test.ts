import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VaultKeyring, type VaultConfigFile } from '@fkb/crypto';
import { ControlDatabase, preflightProductionDataDir } from '@fkb/storage';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { initVaultDataDir } from './cli/init-vault.js';
import {
  createMfaTestContext,
  loginAdminSession,
  MFA_TEST_MASTER_PASS,
  MFA_TEST_MEMBER_PASS,
  seedActiveAdminUser,
  seedActiveMemberUser,
} from './test-auth-helper.js';
import { generateTotpCode } from './totp.js';

function listRelativeTree(rootDir: string, prefix = ''): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(rootDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    out.push(rel);
    if (entry.isDirectory()) {
      out.push(...listRelativeTree(join(rootDir, entry.name), rel));
    }
  }
  return out;
}

describe('v1.6–v1.7 实施审查 P2 回归验收（09–10）', () => {
  let vaultConfig: VaultConfigFile;
  const dirsToClean: string[] = [];

  beforeAll(async () => {
    vaultConfig = await VaultKeyring.initialize(MFA_TEST_MASTER_PASS);
  });

  afterEach(() => {
    while (dirsToClean.length > 0) {
      rmSync(dirsToClean.pop()!, { recursive: true, force: true });
    }
  });

  function mkTemp(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirsToClean.push(dir);
    return dir;
  }

  it('09. 个人设置启用与换绑验证器：HTML 首码输错可沿同一绑定记录重试免重扫，到期后明确提示重新开始', async () => {
    const ctx = createMfaTestContext(vaultConfig);
    try {
      const { engine, authSecretKey, makeAdminApp, nowMs, advanceMs } = ctx;
      seedActiveAdminUser(engine, { authSecretKey });
      seedActiveMemberUser(engine, { userId: 'u_mem_self', passphrase: MFA_TEST_MEMBER_PASS });
      const app = makeAdminApp();

      const memLogin = await loginAdminSession(app, {
        userId: 'u_mem_self',
        passphrase: MFA_TEST_MEMBER_PASS,
      });

      // 1. HTML 表单发起启用验证器 -> 303 到 /account/mfa/bind?enrollment_id=...
      const startRes = await app.request('/account/mfa/enroll-start', {
        method: 'POST',
        headers: {
          Cookie: memLogin.sessionCookie,
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'text/html',
        },
        body: new URLSearchParams({ current_passphrase: MFA_TEST_MEMBER_PASS }).toString(),
      });
      expect(startRes.status).toBe(303);
      const bindUrl = startRes.headers.get('location')!;
      expect(bindUrl).toMatch(/^\/account\/mfa\/bind\?enrollment_id=/);

      const bindPage1 = await app.request(bindUrl, {
        headers: { Cookie: memLogin.sessionCookie, Accept: 'text/html' },
      });
      expect(bindPage1.status).toBe(200);
      const html1 = await bindPage1.text();
      const enrollId = html1.match(/name="enrollment_id" value="([^"]+)"/)![1]!;
      const secret1 = html1.match(/<code[^>]*>([A-Z2-7]+)<\/code>/)![1]!;

      // 2. 首码输错后重定向回同一条绑定记录（无需重新扫码，Base32 密钥与 enrollment_id 完全一致）
      const wrongRes = await app.request('/account/mfa/enroll-confirm', {
        method: 'POST',
        headers: {
          Cookie: memLogin.sessionCookie,
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'text/html',
        },
        body: new URLSearchParams({ enrollment_id: enrollId, totp: '000000' }).toString(),
      });
      expect(wrongRes.status).toBe(303);
      const retryLoc = wrongRes.headers.get('location')!;
      expect(retryLoc).toContain(`/account/mfa/bind?enrollment_id=${encodeURIComponent(enrollId)}`);

      const retryPage = await app.request(retryLoc, {
        headers: { Cookie: memLogin.sessionCookie, Accept: 'text/html' },
      });
      const retryHtml = await retryPage.text();
      expect(retryHtml).toContain(secret1);
      expect(retryHtml).toContain('无需重新扫码');

      // 3. 用同一条绑定记录输入正确动态码即可完成绑定
      const okConfirm = await app.request('/account/mfa/enroll-confirm', {
        method: 'POST',
        headers: {
          Cookie: memLogin.sessionCookie,
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'text/html',
        },
        body: new URLSearchParams({
          enrollment_id: enrollId,
          totp: generateTotpCode(secret1, nowMs()),
        }).toString(),
      });
      expect(okConfirm.status).toBe(200);
      expect(await okConfirm.text()).toContain('验证器已启用');

      // 4. 换绑场景过期后明确重定向至 /?tab=security 提示重新开始
      advanceMs(35_000);
      const reLogin = await loginAdminSession(app, {
        userId: 'u_mem_self',
        passphrase: MFA_TEST_MEMBER_PASS,
        totpSecret: secret1,
        timestampMs: nowMs(),
      });
      advanceMs(35_000);
      const rebindStart = await app.request('/account/mfa/rebind-start', {
        method: 'POST',
        headers: {
          Cookie: reLogin.sessionCookie,
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'text/html',
        },
        body: new URLSearchParams({
          current_passphrase: MFA_TEST_MEMBER_PASS,
          totp: generateTotpCode(secret1, nowMs()),
        }).toString(),
      });
      expect(rebindStart.status).toBe(303);
      const rebindBindUrl = rebindStart.headers.get('location')!;
      const rebindId = new URL(`http://127.0.0.1${rebindBindUrl}`).searchParams.get('enrollment_id')!;

      advanceMs(31 * 60 * 1000);
      const expiredRes = await app.request('/account/mfa/rebind-confirm', {
        method: 'POST',
        headers: {
          Cookie: reLogin.sessionCookie,
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'text/html',
        },
        body: new URLSearchParams({ enrollment_id: rebindId, totp: '123456' }).toString(),
      });
      expect(expiredRes.status).toBe(303);
      const expiredLoc = decodeURIComponent(expiredRes.headers.get('location')!);
      expect(expiredLoc).toContain('/?tab=security&err=');
      expect(expiredLoc).toContain('已到期');
    } finally {
      ctx.cleanup();
    }
  });

  it('10. 只读预检文件变化边界与 WAL 恢复可见性：失败与成功均不改控制库主文件及业务表，且完整可见未 checkpoint 的 WAL 记录', async () => {
    const base = mkTemp('fkb-p2-10-');
    const dataDir = join(base, 'live');
    await initVaultDataDir({ dataDir, masterPassphrase: MFA_TEST_MASTER_PASS });

    // 1. 干净无 -wal/-shm 目录执行失败预检（ERR_IDEMPOTENCY_KEY_INVALID）与成功预检
    const controlFile = join(dataDir, 'state/control.sqlite');
    const shaBefore = createHash('sha256').update(readFileSync(controlFile)).digest('hex');
    const filesBefore = listRelativeTree(dataDir);

    expect(() => preflightProductionDataDir(dataDir, { idempotencyHmacKey: '   ' })).toThrow(
      /ERR_IDEMPOTENCY_KEY_INVALID/,
    );
    const filesAfterFail = listRelativeTree(dataDir).filter(
      (f) => f !== 'state/control.sqlite-wal' && f !== 'state/control.sqlite-shm',
    );
    expect(filesAfterFail).toEqual(filesBefore);
    expect(createHash('sha256').update(readFileSync(controlFile)).digest('hex')).toBe(shaBefore);

    const okResult = preflightProductionDataDir(dataDir);
    expect(okResult.userCount).toBe(1);
    const filesAfterOk = listRelativeTree(dataDir).filter(
      (f) => f !== 'state/control.sqlite-wal' && f !== 'state/control.sqlite-shm',
    );
    expect(filesAfterOk).toEqual(filesBefore);
    expect(createHash('sha256').update(readFileSync(controlFile)).digest('hex')).toBe(shaBefore);

    // 2. 构造崩溃恢复场景：新提交的用户与幂等记录仅留在活跃 control.sqlite-wal 中尚未 checkpoint
    const walDir = join(base, 'wal-live');
    cpSync(dataDir, walDir, { recursive: true });
    const crashDir = join(base, 'wal-crash-copy');
    const writer = new ControlDatabase(join(walDir, 'state/control.sqlite'));
    try {
      writer.db.pragma('wal_autocheckpoint = 0');
      writer.upsertUser({
        user_id: 'u_wal_only',
        display_name: 'WAL User',
        role: 'member',
        allowed_workspaces_json: '[]',
        l2_arbiter_user_id: 'u_admin',
        status: 'ACTIVE',
        created_at: '2026-12-16T08:00:00Z',
      });
      writer
        .stmt(
          `INSERT INTO idempotency_store (idem_key, client_id, tool_name, req_hash, response_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run('wal-idem-1', 'c_admin_daily', 'capture', 'hash-wal', '{}', '2026-12-16T08:00:00Z');
      // 模拟进程异常退出时拷贝包含未 checkpoint WAL 的现场目录
      cpSync(walDir, crashDir, { recursive: true });
    } finally {
      writer.close();
    }

    expect(existsSync(join(crashDir, 'state/control.sqlite-wal'))).toBe(true);
    // 只读预检必须看见 WAL 中已提交的 idempotency_store 记录并报 ERR_IDEMPOTENCY_KEY_MISSING
    expect(() => preflightProductionDataDir(crashDir)).toThrow(/ERR_IDEMPOTENCY_KEY_MISSING/);

    // 补回配对密钥后预检通过并可见 WAL 中提交的第 2 位用户
    const pf = preflightProductionDataDir(crashDir, { idempotencyHmacKey: 'restored-wal-key' });
    expect(pf.userCount).toBe(2);
    expect(pf.hasIdempotencyHistory).toBe(true);
  });
});
