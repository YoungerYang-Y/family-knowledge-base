import { randomBytes } from 'node:crypto';

export type OneTimeSecretFlash =
  | { kind: 'bearer_token'; clientId: string; token: string }
  | { kind: 'activation_code'; userId: string; code: string; expiresAt: string }
  | { kind: 'reset_code'; userId: string; code: string; expiresAt: string }
  | { kind: 'recovery_codes'; userId: string; codes: string[]; title: string };

interface StoredFlashEntry {
  ownerScope: string;
  payload: OneTimeSecretFlash;
  expiresAtMs: number;
}

const FLASH_TTL_MS = 120_000;

/**
 * 进程内单次读取敏感闪存信封，严格绑定当前已认证会话或受限流程作用域。
 * 确保新签发的 Bearer Token、一次性激活/重置码与恢复码绝不进入重定向 URL 或浏览器历史，且仅展示一次。
 */
export class OneTimeSecretFlashStore {
  private readonly entries = new Map<string, StoredFlashEntry>();

  private prune(nowMs: number): void {
    for (const [key, entry] of this.entries.entries()) {
      if (entry.expiresAtMs <= nowMs) this.entries.delete(key);
    }
  }

  put(ownerScope: string, payload: OneTimeSecretFlash, nowMs: number): string {
    this.prune(nowMs);
    const id = randomBytes(16).toString('hex');
    this.entries.set(id, {
      ownerScope,
      payload,
      expiresAtMs: nowMs + FLASH_TTL_MS,
    });
    return id;
  }

  take(ownerScope: string, id: string | undefined, nowMs: number): OneTimeSecretFlash | null {
    if (!id) return null;
    this.prune(nowMs);
    const entry = this.entries.get(id);
    if (!entry) return null;
    if (entry.ownerScope !== ownerScope || entry.expiresAtMs <= nowMs) return null;
    this.entries.delete(id);
    return entry.payload;
  }
}
