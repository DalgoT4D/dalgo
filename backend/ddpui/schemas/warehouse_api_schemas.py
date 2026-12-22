from typing import Any, Literal, Optional

from pydantic import ConfigDict, model_validator
from ninja import Field, Schema


class RequestorColumnSchema(Schema):
    """
    schema to query on insights for a column
    """

    db_schema: str
    db_table: str
    column_name: str
    filter: Optional[dict] = None
    refresh: bool = False


class AskWarehouseRequest(Schema):
    """
    Payload to ask warehouse a question to be responded via llm
    """

    sql: str
    user_prompt: str


class SaveLlmSessionRequest(Schema):
    """
    Payload to save the llm analysis session for future reference
    """

    session_name: str
    overwrite: bool = False
    old_session_id: Optional[str] = None  # if overwrite is True, then this is required


class LlmSessionFeedbackRequest(Schema):
    """
    Payload to give feedback for llm session
    """

    feedback: str


class ExploreInput(Schema):
    model_config = ConfigDict(extra="forbid")


MAX_EXPLORE_CURSOR_LENGTH = 16384


class ExploreSort(ExploreInput):
    column: str = Field(min_length=1, max_length=300)
    direction: Literal["asc", "desc"]


class ExploreFilter(ExploreInput):
    column: str = Field(min_length=1, max_length=300)
    operator: Literal["eq", "ne", "gt", "gte", "lt", "lte", "contains", "is_null", "is_not_null"]
    value: str | None = Field(default=None, max_length=2000)

    @model_validator(mode="after")
    def validate_value(self):
        if (self.operator in ("is_null", "is_not_null")) != (self.value is None):
            raise ValueError("Provide a value except for null checks.")
        return self


class ExplorePageRequest(ExploreInput):
    cursor: str | None = Field(default=None, min_length=1, max_length=MAX_EXPLORE_CURSOR_LENGTH)
    offset: int | None = Field(default=None, ge=0, le=2**53 - 1, strict=True)
    page_token: str | None = Field(default=None, min_length=1, max_length=1024)

    @model_validator(mode="after")
    def validate_paging(self):
        if self.cursor is not None and self.offset is not None:
            raise ValueError("Provide either cursor or offset.")
        if self.page_token is not None and self.offset is None:
            raise ValueError("Provide an offset with a page token.")
        return self


class ExplorePreviewRequest(ExplorePageRequest):
    schema_name: str = Field(alias="schema", min_length=1, max_length=1024)
    table: str = Field(min_length=1, max_length=1024)
    sort: ExploreSort | None = None
    sorts: list[ExploreSort] = Field(default_factory=list, max_length=30)
    filters: list[ExploreFilter] = Field(default_factory=list, max_length=30)
    filter_mode: Literal["and", "or"] = "and"

    @model_validator(mode="after")
    def validate_sorts(self):
        if self.sort and self.sorts:
            raise ValueError("Provide either sort or sorts.")
        if len({rule.column for rule in self.sorts}) != len(self.sorts):
            raise ValueError("Sort each column only once.")
        return self


class ExploreQueryRequest(ExplorePageRequest):
    sql: str = Field(min_length=1, max_length=50000)


class ExploreQueryDownloadRequest(ExploreInput):
    sql: str = Field(min_length=1, max_length=50000)
    export_token: str = Field(min_length=1, max_length=1024)


class ExploreColumn(Schema):
    name: str
    data_type: str


class ExploreResult(Schema):
    columns: list[ExploreColumn]
    rows: list[list[Any]]
    next_cursor: str | None = None
    previous_cursor: str | None = None
    page_token: str | None = None
    total_rows: int | None = None
    offset: int = 0
    page_size: int = 0
    truncated: bool = False


class ExploreQueryResult(ExploreResult):
    export_token: str | None = None
