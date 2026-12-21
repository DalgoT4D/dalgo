"""Errors raised by row access; the API maps them to HTTP codes."""


class AccessListBlockedError(Exception):
    """The uploaded file has blocking errors and was not stored."""

    def __init__(self, errors: list[dict]):
        super().__init__("access list has blocking errors")
        self.errors = errors


class DraftExistsError(Exception):
    """The org already has an unsaved upload."""

    def __init__(self, uploaded_by: str, uploaded_at):
        super().__init__(f"{uploaded_by} has an unsaved upload")
        self.uploaded_by = uploaded_by
        self.uploaded_at = uploaded_at


class DraftNotCurrentError(Exception):
    """The upload named in the request is no longer the org's draft."""


class PreviewUserNotFoundError(Exception):
    """The preview header names someone who isn't in this org."""


class PdfRenderUserNotFoundError(Exception):
    """A PDF render names someone who isn't in the report's org."""
