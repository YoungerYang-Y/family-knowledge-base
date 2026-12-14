import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { Audience } from '@fkb/schema';

export interface SessionEchoEntry {
  capture_id: string;
  user_id: string;
  client_id: string;
  audience: Audience;
  domain: string;
  content: string;
  recorded_at: string;
}

interface EncryptedEchoSlot {
  capture_id: string;
  user_id: string;
  client_id: string;
  audience: Audience;
  domain: string;
  recorded_at: string;
  iv: Buffer;
  authTag: Buffer;
  ciphertext: Buffer;
  expiresAtMs: number;
}

const DEFAULT_MAX_ENTRIES = 100;
const DEFAULT_TTL_MS = 30 * 60 * 1000; // 30 minutes (v1.1 P3)

/**
 * Ephemeral in-memory encrypted cache for L2-fused captures (v1.1 P3).
 * - Never touches disk; encrypted with process-ephemeral AES-256-GCM key.
 * - Bound strictly to (user_id, client_id).
 * - Evicts/expires with Buffer.fill(0) zeroing.
 */
export class SessionEchoCache {
  private readonly key: Buffer;
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly slots = new Map<string, EncryptedEchoSlot>();

  constructor(opts?: { maxEntries?: number; ttlMs?: number }) {
    this.key = randomBytes(32);
    this.maxEntries = opts?.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.ttlMs = opts?.ttlMs ?? DEFAULT_TTL_MS;
  }

  private wipeSlot(slot: EncryptedEchoSlot): void {
    slot.iv.fill(0);
    slot.authTag.fill(0);
    slot.ciphertext.fill(0);
  }

  private pruneExpired(nowMs: number): void {
    for (const [id, slot] of this.slots.entries()) {
      if (slot.expiresAtMs <= nowMs) {
        this.wipeSlot(slot);
        this.slots.delete(id);
      }
    }
  }

  put(entry: SessionEchoEntry, nowMs = Date.now()): void {
    this.pruneExpired(nowMs);

    if (this.slots.has(entry.capture_id)) {
      const existing = this.slots.get(entry.capture_id)!;
      this.wipeSlot(existing);
      this.slots.delete(entry.capture_id);
    }

    while (this.slots.size >= this.maxEntries) {
      const oldestKey = this.slots.keys().next().value;
      if (!oldestKey) break;
      const oldest = this.slots.get(oldestKey)!;
      this.wipeSlot(oldest);
      this.slots.delete(oldestKey);
    }

    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    const ciphertext = Buffer.concat([cipher.update(entry.content, 'utf8'), cipher.final()]);
    const authTag = cipher.getAuthTag();

    this.slots.set(entry.capture_id, {
      capture_id: entry.capture_id,
      user_id: entry.user_id,
      client_id: entry.client_id,
      audience: entry.audience,
      domain: entry.domain,
      recorded_at: entry.recorded_at,
      iv,
      authTag,
      ciphertext,
      expiresAtMs: nowMs + this.ttlMs,
    });
  }

  /**
   * Queries cached L2-fused captures ONLY for the exact same (user_id, client_id).
   */
  listForSession(
    userId: string,
    clientId: string,
    opts?: { domain?: string; nowMs?: number },
  ): SessionEchoEntry[] {
    const nowMs = opts?.nowMs ?? Date.now();
    this.pruneExpired(nowMs);

    const results: SessionEchoEntry[] = [];
    for (const slot of this.slots.values()) {
      if (slot.user_id !== userId || slot.client_id !== clientId) continue;
      if (opts?.domain && slot.domain !== opts.domain) continue;

      const decipher = createDecipheriv('aes-256-gcm', this.key, slot.iv);
      decipher.setAuthTag(slot.authTag);
      const plainBuf = Buffer.concat([decipher.update(slot.ciphertext), decipher.final()]);
      const content = plainBuf.toString('utf8');
      plainBuf.fill(0);

      results.push({
        capture_id: slot.capture_id,
        user_id: slot.user_id,
        client_id: slot.client_id,
        audience: slot.audience,
        domain: slot.domain,
        content,
        recorded_at: slot.recorded_at,
      });
    }
    return results.reverse();
  }

  /** Removes entry after proposal resolution/archival to prevent duplicate search hits. */
  remove(captureId: string): boolean {
    const slot = this.slots.get(captureId);
    if (!slot) return false;
    this.wipeSlot(slot);
    this.slots.delete(captureId);
    return true;
  }

  clear(): void {
    for (const slot of this.slots.values()) {
      this.wipeSlot(slot);
    }
    this.slots.clear();
  }

  get size(): number {
    return this.slots.size;
  }
}
