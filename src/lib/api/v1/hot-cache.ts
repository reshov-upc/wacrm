// ============================================================
// Short-lived in-memory cache for hot public-API paths.
//
// The bulk template endpoint (`/api/v1/messages/template-raw`) needs
// the API key's account and the account's WhatsApp config before it
// can call Meta. Both change rarely, so after the first call they come
// from memory instead of a Supabase round trip each.
//
// Entries live for TTL_MS. A revoked key, or a reconnected WhatsApp
// number, is therefore picked up within that window, not instantly.
// The cache is per process: every server instance warms its own.
// Keys are prefixed with the tenant id, since one process serves
// several tenant schemas.
// ============================================================

import { currentTenant } from '@/lib/tenant/context';

const HOT_CACHE_TTL_MS = 60_000;

interface Entry<T> {
  value: T;
  expiresAt: number;
}

export class HotCache<T> {
  private readonly entries = new Map<string, Entry<T>>();

  constructor(private readonly ttlMs: number = HOT_CACHE_TTL_MS) {}

  private key(id: string): string {
    return `${currentTenant().id}:${id}`;
  }

  get(id: string): T | undefined {
    const k = this.key(id);
    const hit = this.entries.get(k);
    if (!hit) return undefined;
    if (hit.expiresAt <= Date.now()) {
      this.entries.delete(k);
      return undefined;
    }
    return hit.value;
  }

  set(id: string, value: T): void {
    this.entries.set(this.key(id), {
      value,
      expiresAt: Date.now() + this.ttlMs,
    });
  }

  delete(id: string): void {
    this.entries.delete(this.key(id));
  }
}
