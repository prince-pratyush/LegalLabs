export const auditHash = () => "#/admin/audit";

export function parseAuditRoute(hash: string): boolean {
  return hash.replace(/^#\/?/, "").split("?")[0] === "admin/audit";
}
