import { describe, expect, it } from 'vitest';
import { VaultKeyring } from './keyring.js';
import { detectL3Violation } from './l3-detector.js';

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
});
