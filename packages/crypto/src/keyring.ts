import { randomBytes } from 'node:crypto';
import * as age from 'age-encryption';

const MIN_PASSPHRASE_LENGTH = 12;

export interface VaultConfigFile {
  recipient: string;
  armored_identity: string;
}

export class VaultKeyring {
  private readonly recipient: string;
  private readonly armoredIdentity: string;
  private maskedKey: Buffer | null = null;
  private sessionPad: Buffer | null = null;

  constructor(config: VaultConfigFile) {
    if (!config.recipient.startsWith('age1')) {
      throw new Error('ERR_INVALID_VAULT_CONFIG: invalid age recipient');
    }
    if (!config.armored_identity.includes('BEGIN AGE ENCRYPTED FILE')) {
      throw new Error('ERR_INVALID_VAULT_CONFIG: invalid armored identity');
    }
    this.recipient = config.recipient;
    this.armoredIdentity = config.armored_identity;
  }

  static async initialize(masterPassphrase: string): Promise<VaultConfigFile> {
    if (masterPassphrase.length < MIN_PASSPHRASE_LENGTH) {
      throw new Error(`ERR_WEAK_PASSPHRASE: minimum length is ${MIN_PASSPHRASE_LENGTH}`);
    }
    const identity = await age.generateIdentity();
    const recipient = await age.identityToRecipient(identity);
    const encrypter = new age.Encrypter();
    encrypter.setScryptWorkFactor(18);
    encrypter.setPassphrase(masterPassphrase);
    const encrypted = await encrypter.encrypt(identity);
    return {
      recipient,
      armored_identity: age.armor.encode(encrypted),
    };
  }

  get isUnlocked(): boolean {
    return this.maskedKey !== null && this.sessionPad !== null;
  }

  /** Public-key encryption: works even when VaultKeyring is LOCKED (INV-02). */
  async sealToArmored(plaintext: string): Promise<string> {
    const encrypter = new age.Encrypter();
    encrypter.addRecipient(this.recipient);
    const encrypted = await encrypter.encrypt(plaintext);
    return age.armor.encode(encrypted);
  }

  async unlock(masterPassphrase: string): Promise<void> {
    const decrypter = new age.Decrypter();
    decrypter.addPassphrase(masterPassphrase);
    // Note: JS strings are immutable in V8 until GC; XOR-masking reduces resting-heap exposure.
    const identityStr = await decrypter.decrypt(age.armor.decode(this.armoredIdentity), 'text');
    const rawBuf = Buffer.from(identityStr.trim(), 'utf8');
    const pad = randomBytes(rawBuf.length);
    const masked = Buffer.allocUnsafe(rawBuf.length);
    for (let i = 0; i < rawBuf.length; i++) {
      masked[i] = rawBuf[i]! ^ pad[i]!;
    }
    rawBuf.fill(0);
    this.lock();
    this.sessionPad = pad;
    this.maskedKey = masked;
  }

  async unsealArmored(armored: string): Promise<string> {
    if (!this.maskedKey || !this.sessionPad) {
      throw new Error('ERR_VAULT_LOCKED');
    }
    const rawBuf = Buffer.allocUnsafe(this.maskedKey.length);
    for (let i = 0; i < rawBuf.length; i++) {
      rawBuf[i] = this.maskedKey[i]! ^ this.sessionPad[i]!;
    }
    try {
      const decrypter = new age.Decrypter();
      decrypter.addIdentity(rawBuf.toString('utf8'));
      return await decrypter.decrypt(age.armor.decode(armored), 'text');
    } finally {
      rawBuf.fill(0);
    }
  }

  lock(): void {
    this.maskedKey?.fill(0);
    this.sessionPad?.fill(0);
    this.maskedKey = null;
    this.sessionPad = null;
  }
}
