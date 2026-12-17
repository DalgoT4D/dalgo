"""Row access entries in Dalgo's audit log."""

from ddpui.core.audit_log_service import create_audit_log
from ddpui.models.audit_log import AuditLogAction, AuditLogResourceType

UPLOADED = "uploaded"
SAVED = "saved"
INVITES_SENT = "invites_sent"
DISCARDED = "discarded"
TURNED_ON = "turned_on"
TURNED_OFF = "turned_off"

ACTION_FOR_EVENT = {
    UPLOADED: AuditLogAction.CREATE,
    SAVED: AuditLogAction.UPDATE,
    INVITES_SENT: AuditLogAction.EXECUTE,
    DISCARDED: AuditLogAction.DELETE,
    TURNED_ON: AuditLogAction.UPDATE,
    TURNED_OFF: AuditLogAction.UPDATE,
}


def log_row_access(org, orguser, event: str, resource_id="", **fields) -> None:
    """One row access entry; `event` tells the History what happened."""
    create_audit_log(
        org=org,
        orguser=orguser,
        resource_type=AuditLogResourceType.ROW_ACCESS,
        resource_id=str(resource_id),
        action=ACTION_FOR_EVENT[event],
        resource_fields={"event": event, **fields},
    )
