import { type DB, now } from "../db";
import { type AppC, clientIp } from "../http";

export interface AuditInput {
  actorId: string | null;
  action: string; // dotted verb, e.g. "share.create", "node.visibility", "user.role"
  targetType?: string | null;
  targetId?: string | null;
  details?: Record<string, unknown> | null;
  ip?: string | null;
}

/** Records a security-relevant action. Never include secrets, tokens or file contents in details. */
export function recordAudit(db: DB, input: AuditInput) {
  db.query("INSERT INTO audit_log (at, actor_id, action, target_type, target_id, details, ip) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    now(),
    input.actorId,
    input.action,
    input.targetType ?? null,
    input.targetId ?? null,
    input.details ? JSON.stringify(input.details) : null,
    input.ip ?? null,
  );
}

/** recordAudit with the request's actor and client IP. */
export function audit(c: AppC, action: string, target?: { type: string; id: string } | null, details?: Record<string, unknown> | null) {
  const current = c.get("actor");
  recordAudit(c.get("ctx").db, {
    actorId: current?.kind === "user" ? current.user.id : null,
    action,
    targetType: target?.type ?? null,
    targetId: target?.id ?? null,
    details: details ?? null,
    ip: clientIp(c),
  });
}
