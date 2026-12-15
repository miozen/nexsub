export interface AuditEventInput {
  actor: "owner" | "system";
  action: string;
  entityType: string;
  entityId: string;
  summary: string;
  requestId: string;
  createdAt?: string;
}

export function prepareAuditStatement(
  db: D1Database,
  input: AuditEventInput,
): D1PreparedStatement {
  const createdAt = input.createdAt ?? new Date().toISOString();
  return db
    .prepare(
      `INSERT INTO audit_events (
         id,
         actor,
         action,
         entity_type,
         entity_id,
         summary,
         request_id,
         created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      crypto.randomUUID(),
      input.actor,
      input.action,
      input.entityType,
      input.entityId,
      input.summary,
      input.requestId,
      createdAt,
    );
}
