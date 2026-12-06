/**
 * 放弃旧会话时的撤销回调登记表：打破 `identity.ts` ↔ `security.ts` / `client.ts`
 * 的环依赖，同时避免 Rolldown 对 `api/security.ts` 的无效动态导入警告。
 */
type SessionRevoker = (sessionId: string) => Promise<void>;

let revoker: SessionRevoker | null = null;

export function registerSessionRevoker(fn: SessionRevoker): void {
  revoker = fn;
}

export function revokeAbandonedSession(sessionId: string): Promise<void> {
  return revoker ? revoker(sessionId) : Promise.resolve();
}
