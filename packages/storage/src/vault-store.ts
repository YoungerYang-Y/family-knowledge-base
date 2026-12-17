import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { VaultKeyring } from '@fkb/crypto';
import { FkbError } from '@fkb/schema';

export interface SealedArchivedL2Payload {
  id: string;
  version: number;
  body: string;
  ext?: Record<string, unknown>;
  stub_title?: string;
  tags?: string[];
}

const SAFE_ID_REGEX = /^[A-Za-z0-9_-]{1,64}$/;

function assertSafeId(id: string): void {
  if (!SAFE_ID_REGEX.test(id)) {
    throw new Error(`ERR_INVALID_VAULT_ID: ${id}`);
  }
}

export class VaultL2Store {
  private readonly archivedDir: string;
  private readonly quarantineDir: string;
  private readonly keyring: VaultKeyring;

  constructor(vaultL2Dir: string, keyring: VaultKeyring) {
    this.archivedDir = join(vaultL2Dir, 'archived');
    this.quarantineDir = join(vaultL2Dir, 'quarantine');
    this.keyring = keyring;
    mkdirSync(this.archivedDir, { recursive: true, mode: 0o700 });
    mkdirSync(this.quarantineDir, { recursive: true, mode: 0o700 });
  }

  private writeAtomic(targetPath: string, content: string): void {
    const tmpPath = `${targetPath}.tmp.${process.pid}`;
    writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmpPath, targetPath);
  }

  /** Public-key seal: works even when VaultKeyring is LOCKED (INV-02). */
  async sealArchived(payload: SealedArchivedL2Payload): Promise<string> {
    const write = await this.prepareArchived(payload);
    return write();
  }

  /** 加密期间允许其他请求前进，交由调用方在最终版本检查后同步写入。 */
  async prepareArchived(payload: SealedArchivedL2Payload): Promise<() => string> {
    assertSafeId(payload.id);
    const armored = await this.keyring.sealToArmored(JSON.stringify(payload));
    const targetPath = join(this.archivedDir, `${payload.id}.sealed`);
    return () => {
      this.writeAtomic(targetPath, armored);
      return targetPath;
    };
  }

  async unsealArchived(id: string): Promise<SealedArchivedL2Payload> {
    assertSafeId(id);
    if (!this.keyring.isUnlocked) {
      throw new FkbError('ERR_VAULT_LOCKED', 'ERR_VAULT_LOCKED: Vault keyring is locked');
    }
    const targetPath = join(this.archivedDir, `${id}.sealed`);
    try {
      const armored = readFileSync(targetPath, 'utf8');
      const plain = await this.keyring.unsealArmored(armored);
      return JSON.parse(plain) as SealedArchivedL2Payload;
    } catch (err) {
      if (err instanceof FkbError) throw err;
      if (err instanceof Error && err.message.includes('ERR_VAULT_LOCKED')) {
        throw new FkbError('ERR_VAULT_LOCKED', 'ERR_VAULT_LOCKED: Vault keyring is locked');
      }
      throw new FkbError(
        'ERR_STORAGE_FAILURE',
        `Archived L2 ciphertext missing or corrupted for "${id}"`,
        { entry_id: id },
      );
    }
  }

  hasArchived(id: string): boolean {
    assertSafeId(id);
    return existsSync(join(this.archivedDir, `${id}.sealed`));
  }

  /** Public-key seal: works even when VaultKeyring is LOCKED (INV-02). */
  async sealQuarantine(id: string, payload: Record<string, unknown>): Promise<string> {
    assertSafeId(id);
    const armored = await this.keyring.sealToArmored(JSON.stringify(payload));
    const targetPath = join(this.quarantineDir, `${id}.sealed`);
    this.writeAtomic(targetPath, armored);
    return targetPath;
  }

  /** 返回隔离区密文解密后的原始 UTF-8 字符串，供 review_digest 精确计算 payloadSha256。 */
  async unsealQuarantineRaw(id: string): Promise<string> {
    assertSafeId(id);
    if (!this.keyring.isUnlocked) {
      throw new FkbError('ERR_VAULT_LOCKED', 'ERR_VAULT_LOCKED: Vault keyring is locked');
    }
    const targetPath = join(this.quarantineDir, `${id}.sealed`);
    try {
      const armored = readFileSync(targetPath, 'utf8');
      return await this.keyring.unsealArmored(armored);
    } catch (err) {
      if (err instanceof FkbError) throw err;
      if (err instanceof Error && err.message.includes('ERR_VAULT_LOCKED')) {
        throw new FkbError('ERR_VAULT_LOCKED', 'ERR_VAULT_LOCKED: Vault keyring is locked');
      }
      throw new FkbError(
        'ERR_STORAGE_FAILURE',
        `Quarantine L2 ciphertext missing or corrupted for "${id}"`,
        { proposal_id: id },
      );
    }
  }

  async unsealQuarantine<T = Record<string, unknown>>(id: string): Promise<T> {
    const plain = await this.unsealQuarantineRaw(id);
    try {
      return JSON.parse(plain) as T;
    } catch {
      throw new FkbError(
        'ERR_STORAGE_FAILURE',
        `Quarantine L2 plaintext JSON corrupted for "${id}"`,
        { proposal_id: id },
      );
    }
  }

  deleteQuarantine(id: string): void {
    assertSafeId(id);
    const targetPath = join(this.quarantineDir, `${id}.sealed`);
    if (existsSync(targetPath)) {
      unlinkSync(targetPath);
    }
  }
}
