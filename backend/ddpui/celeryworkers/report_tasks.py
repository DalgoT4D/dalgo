"""Celery tasks for report email sharing"""

import re
from typing import Optional

from ddpui.celery import app
from ddpui.core.notifications.notifications_functions import create_notification
from ddpui.core.notifications.templates import render_share_report_email
from ddpui.core.notifications.triggers.report_share import notify_report_shared
from ddpui.core.reports.pdf_export_service import PdfExportService
from ddpui.core.reports.report_service import ReportService
from ddpui.core.rls import row_scope
from ddpui.models.org_user import OrgUser
from ddpui.models.report import ReportSnapshot
from ddpui.schemas.notifications_api_schemas import NotificationDataSchema
from ddpui.utils.custom_logger import CustomLogger

logger = CustomLogger("ddpui.celeryworkers.report_tasks")


def _recipients_by_render(org, recipient_emails: list) -> dict[Optional[str], list]:
    """Recipient emails grouped by the PDF they get under row access (see pdf_render_as)."""
    orgusers = {
        ou.user.email.lower(): ou
        for ou in OrgUser.objects.filter(org=org).select_related("user", "org", "new_role")
    }
    groups: dict[Optional[str], list] = {}
    for email in recipient_emails:
        render_as = row_scope.pdf_render_as(org, orgusers.get(email.lower()))
        groups.setdefault(render_as, []).append(email)
    return groups


@app.task(bind=True)
def send_report_email_task(
    self,
    snapshot_id,
    orguser_id,
    recipient_emails,
    subject=None,
):
    """Generate a PDF of the report and email it to all recipients.

    Args:
        snapshot_id: The snapshot ID
        orguser_id: The ID of the OrgUser who triggered the share
        recipient_emails: List of email addresses to send to
        subject: Optional custom email subject line
    """
    snapshot = ReportSnapshot.objects.get(id=snapshot_id)
    orguser = OrgUser.objects.select_related("user").get(id=orguser_id)

    sender_name = orguser.user.email
    report_title = snapshot.title

    # Always include the private (authenticated) URL
    private_url = ReportService._build_private_url(snapshot_id)

    # Include the public URL only if the report is publicly shared
    public_url = None
    if snapshot.is_public and snapshot.public_share_token:
        public_url = ReportService._build_public_url(snapshot.public_share_token)

    failed_recipients: list = []
    # not sent yet; counted as failed if the task stops early
    pending: list = list(recipient_emails)

    try:
        # Ensure a share token exists for PDF generation
        share_token = ReportService.ensure_share_token(snapshot)

        # Sanitize title for filename
        safe_title = re.sub(r"[^\w\s\-]", "", report_title).strip() or "report"
        filename = f"{safe_title}.pdf"

        # Render email template
        plain_text, html_body = render_share_report_email(
            sender_name=sender_name,
            report_title=report_title,
            private_url=private_url,
            public_url=public_url,
        )

        email_subject = subject if subject else f"Report: {report_title}"

        # One PDF per row access view: full access shares one, each Member gets
        # their own, outside emails share one with nothing from filtered tables.
        groups = _recipients_by_render(snapshot.org, recipient_emails)
        logger.info(
            f"Generating {len(groups)} PDF(s) for snapshot {snapshot_id} "
            f"to send to {len(recipient_emails)} recipients"
        )
        for render_as, emails in groups.items():
            pdf_bytes = PdfExportService.generate_pdf(snapshot_id, share_token, render_as=render_as)

            # Fan out through the notifications trigger:
            # - Email PDF to every recipient
            # - Bell entry for recipients that resolve to an OrgUser in the sender's org
            failed_recipients += notify_report_shared(
                sender=orguser,
                snapshot=snapshot,
                recipient_emails=emails,
                email_subject=email_subject,
                plain_body=plain_text,
                html_body=html_body,
                pdf_bytes=pdf_bytes,
                filename=filename,
                private_url=private_url,
            )
            pending = [email for email in pending if email not in emails]

        sent_count = len(recipient_emails) - len(failed_recipients)
        logger.info(
            f"Sent report '{report_title}' to "
            f"{sent_count} of {len(recipient_emails)} recipients"
        )

    except Exception as e:
        logger.error(
            f"Failed to send report '{report_title}': {e}",
            exc_info=True,
        )
        failed_recipients += pending

    finally:
        if failed_recipients:
            failed_str = ", ".join(failed_recipients)
            create_notification(
                NotificationDataSchema(
                    author="System",
                    message=(
                        f'Report "{report_title}" could not be sent to these recipients: {failed_str}. '
                        f"Please try again."
                    ),
                    email_subject=f"Report sharing failed: {report_title}",
                    urgent=True,
                    recipients=[orguser_id],
                )
            )
