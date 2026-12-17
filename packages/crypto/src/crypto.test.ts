import { describe, expect, it } from 'vitest';
import {
  computeAuthKeyCheck,
  decryptPendingTotpSecret,
  decryptTotpSecret,
  encryptPendingTotpSecret,
  encryptTotpSecret,
  generateAuthSecretKeyHex,
  parseAuthSecretKey,
} from './auth-cipher.js';
import { VaultKeyring } from './keyring.js';
import { detectL3InPayload, detectL3Violation } from './l3-detector.js';
import {
  base32Decode,
  base32Encode,
  generateTotpCode,
  generateTotpSecret,
  matchTotpCodeStep,
  verifyTotpCode,
} from './totp.js';

describe('VaultKeyring', () => {
  it('allows sealing while locked (INV-02) and unsealing after unlock', async () => {
    const config = await VaultKeyring.initialize('test-passphrase-high-entropy');
    const keyring = new VaultKeyring(config);

    expect(keyring.isUnlocked).toBe(false);
    const sealed = await keyring.sealToArmored('预算 4.5w–5.2w');
    expect(sealed).toContain('BEGIN AGE ENCRYPTED FILE');

    await expect(keyring.unsealArmored(sealed)).rejects.toThrow('ERR_VAULT_LOCKED');

    await keyring.unlock('test-passphrase-high-entropy');
    expect(keyring.isUnlocked).toBe(true);
    expect(await keyring.unsealArmored(sealed)).toBe('预算 4.5w–5.2w');

    keyring.lock();
    expect(keyring.isUnlocked).toBe(false);
    await expect(keyring.unsealArmored(sealed)).rejects.toThrow('ERR_VAULT_LOCKED');
  });

  it('rejects weak passphrases and malformed vault configs fail-fast', async () => {
    await expect(VaultKeyring.initialize('short')).rejects.toThrow('ERR_WEAK_PASSPHRASE');
    expect(
      () => new VaultKeyring({ recipient: 'bad', armored_identity: 'BEGIN AGE ENCRYPTED FILE' }),
    ).toThrow('ERR_INVALID_VAULT_CONFIG');
    expect(
      () => new VaultKeyring({ recipient: 'age1abc', armored_identity: 'not-armored' }),
    ).toThrow('ERR_INVALID_VAULT_CONFIG');
  });
});

describe('detectL3Violation', () => {
  it('blocks CN resident ID, test Visa card, and API secrets', () => {
    expect(detectL3Violation('证件 11010519491231002X')).toBe('CN_RESIDENT_ID');
    expect(detectL3Violation('备用卡 4111 1111 1111 1111')).toBe('BANK_CARD_PAN');
    expect(detectL3Violation('token: fkb_live_12345678901234567890123456789012')).toBe(
      'API_BEARER_SECRET',
    );
    expect(detectL3Violation('-----BEGIN PRIVATE KEY-----')).toBe('PRIVATE_KEY_BLOCK');
  });

  it('exempts logistics/order numbers unless financial keywords appear (P2)', () => {
    expect(detectL3Violation('快递单号 4111111111111111 已签收')).toBeNull();
    expect(detectL3Violation('订单付款信用卡 4111111111111111')).toBe('BANK_CARD_PAN');
  });

  it('catches full-width digits and underscore-prefixed numbers', () => {
    expect(detectL3Violation('卡号 ４１１１ １１１１ １１１１ １１１１')).toBe('BANK_CARD_PAN');
    expect(detectL3Violation('card_4111111111111111')).toBe('BANK_CARD_PAN');
    expect(detectL3Violation('id_11010519491231002X')).toBe('CN_RESIDENT_ID');
  });

  it('prevents prefix/suffix digit swallowing and avoids hex hash false positives', () => {
    expect(detectL3Violation('卡1 4111 1111 1111 1111')).toBe('BANK_CARD_PAN');
    expect(detectL3Violation('12 4111 1111 1111 1111')).toBe('BANK_CARD_PAN');
    expect(detectL3Violation('4111 1111 1111 1111 2')).toBe('BANK_CARD_PAN');
    expect(
      detectL3Violation('sha256: e3b0c4111111111111111a8f9b110105194912310029cd1234567890abcd'),
    ).toBeNull();
  });

  it('blocks otpauth URIs and FKB v1.6 auth codes/tokens without false positives on ULIDs', () => {
    expect(
      detectL3Violation('扫码绑定 otpauth://totp/FKB:u_admin?secret=JBSWY3DPEHPK3PXP&issuer=FKB'),
    ).toBe('TOTP_OTPAUTH_URI');
    for (const prefix of ['act', 'rst', 'emg', 'rec', 'sess', 'dev', 'mfa', 'authkey']) {
      expect(
        detectL3Violation(`凭据 fkb_${prefix}_1234567890ABCDEF123456`),
        prefix,
      ).toBe('FKB_AUTH_SECRET');
    }
    expect(detectL3Violation('正常条目 01J00000000000000000000001 与说明 fkb_note')).toBeNull();
  });
});

describe('auth-cipher (v1.6 independent TOTP encryption)', () => {
  it('encrypts/decrypts active and pending TOTP secrets bound to userId/enrollmentId', () => {
    const keyHex = generateAuthSecretKeyHex();
    const key = parseAuthSecretKey(keyHex);
    const otherKey = parseAuthSecretKey(generateAuthSecretKeyHex());

    expect(computeAuthKeyCheck(key)).toMatch(/^[a-f0-9]{64}$/);
    expect(computeAuthKeyCheck(key)).not.toBe(computeAuthKeyCheck(otherKey));
    expect(() => parseAuthSecretKey('short-key')).toThrow(/ERR_AUTH_KEY_INVALID/);
    expect(() => parseAuthSecretKey('G'.repeat(64))).toThrow(/ERR_AUTH_KEY_INVALID/);

    const sealed = encryptTotpSecret(key, 'u_admin', 'JBSWY3DPEHPK3PXP');
    expect(sealed).not.toContain('JBSWY3DPEHPK3PXP');
    expect(decryptTotpSecret(key, 'u_admin', sealed)).toBe('JBSWY3DPEHPK3PXP');
    expect(() => decryptTotpSecret(otherKey, 'u_admin', sealed)).toThrow(/ERR_AUTH_SECRET_CORRUPTED/);
    expect(() => decryptTotpSecret(key, 'u_other', sealed)).toThrow(/ERR_AUTH_SECRET_CORRUPTED/);
    expect(() => decryptTotpSecret(key, 'u_admin', `${sealed.slice(0, -2)}00`)).toThrow(
      /ERR_AUTH_SECRET_CORRUPTED/,
    );

    const pending = encryptPendingTotpSecret(key, 'u_member_01', '01J00000000000000000000055', 'NBSWY3DP');
    expect(decryptPendingTotpSecret(key, 'u_member_01', '01J00000000000000000000055', pending)).toBe(
      'NBSWY3DP',
    );
    expect(() =>
      decryptPendingTotpSecret(key, 'u_member_01', '01J00000000000000000000056', pending),
    ).toThrow(/ERR_AUTH_SECRET_CORRUPTED/);
  });
});

describe('totp & recursive payload L3 scanning (v1.8)', () => {
  it('generates and matches RFC 6238 TOTP codes across +/-1 step window', () => {
    const secret = generateTotpSecret();
    expect(base32Encode(base32Decode(secret))).toBe(secret);
    const now = 1_765_000_000_000;
    const step = Math.floor(now / 30_000);
    const curCode = generateTotpCode(secret, now);
    const prevCode = generateTotpCode(secret, now - 30_000);
    const oldCode = generateTotpCode(secret, now - 90_000);

    expect(curCode).toMatch(/^\d{6}$/);
    expect(matchTotpCodeStep(secret, curCode, now)).toBe(step);
    expect(matchTotpCodeStep(secret, prevCode, now)).toBe(step - 1);
    expect(matchTotpCodeStep(secret, oldCode, now)).toBeNull();
    expect(verifyTotpCode(secret, curCode, now)).toBe(true);
    expect(verifyTotpCode(secret, 'abcdef', now)).toBe(false);
  });

  it('scans nested keys, values, totp, reason, intent, validation_scope, and idempotency_key for L3 secrets', () => {
    expect(detectL3InPayload({ totp: 'fkb_rec_1234567890ABCDEF123456' })).toBe('FKB_AUTH_SECRET');
    expect(
      detectL3InPayload({
        validation_scope: {
          environment: 'AGE-SECRET-KEY-1QQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQ',
          coverage: 'unit',
        },
      }),
    ).toBe('AGE_SECRET_KEY');
    expect(
      detectL3InPayload({
        frontmatter: { ext: { 'fkb_rec_1234567890ABCDEF123456': 'ok' } },
      }),
    ).toBe('FKB_AUTH_SECRET');
    expect(detectL3InPayload({ idempotency_key: '11010519491231002X' })).toBe('CN_RESIDENT_ID');
    expect(
      detectL3InPayload({
        target_id: '01J00000000000000000000001',
        review_digest: '0123456789abcdef',
        totp: '123456',
      }),
    ).toBeNull();
  });
});
