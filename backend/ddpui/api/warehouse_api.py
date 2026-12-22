import threading
from typing import List
import json
import csv
from io import StringIO
from tempfile import TemporaryFile
import sqlparse
from sqlparse.tokens import Keyword, Number, Token
import sqlalchemy
from ninja import Router
from ninja.errors import HttpError
import sqlalchemy.exc

from asgiref.sync import sync_to_async
from django.core.handlers.asgi import ASGIRequest
from django.http import FileResponse, StreamingHttpResponse
from ddpui import auth
from ddpui.core import dbtautomation_service
from ddpui.core.explore import service as explore
from ddpui.core.explore.access import (
    explore_access,
    explore_sql_access,
    issue_insights_id,
    warehouse_access,
)
from ddpui.core.explore.preview import require_column
from ddpui.core.explore.structure import table_structure
from ddpui.utils.response_wrapper import ApiResponse, api_response
from ddpui.core.warehousefunctions import get_warehouse_data, fetch_warehouse_tables
from ddpui.core.rls.row_scope import UNRESTRICTED
from ddpui.models.org import OrgWarehouse
from ddpui.models.org_user import OrgUser
from ddpui.core.datainsights.progress import InsightsProgress
from ddpui.utils.custom_logger import CustomLogger
from ddpui.utils.singletaskprogress import SingleTaskProgress
from ddpui.auth import has_permission

from ddpui.utils.warehouse.client.warehouse_factory import WarehouseFactory
from ddpui.core.datainsights.generate_result import GenerateResult, poll_for_column_insights
from ddpui.celeryworkers.tasks import summarize_warehouse_results

from ddpui.schemas.warehouse_api_schemas import (
    ExplorePreviewRequest,
    ExploreQueryDownloadRequest,
    ExploreQueryRequest,
    ExploreQueryResult,
    ExploreResult,
    RequestorColumnSchema,
    AskWarehouseRequest,
    SaveLlmSessionRequest,
    LlmSessionFeedbackRequest,
)
from ddpui.models.llm import (
    LlmSession,
    LlmSessionStatus,
    LlmAssistantType,
)
from ddpui.utils import secretsmanager
from ddpui.utils.helpers import convert_to_standard_types
from ddpui.utils.constants import LIMIT_ROWS_TO_SEND_TO_LLM
from ddpui.utils.redis_client import RedisClient

warehouse_router = Router()
logger = CustomLogger("ddpui")


@warehouse_router.get("/explore/structure")
@explore_access
def get_explore_structure(request, schema_name: str, table_name: str):
    """Describe an accessible table without reading any of its data."""
    return table_structure(request.explore_reader, schema_name, table_name)


@warehouse_router.post("/explore/preview", response=ApiResponse[ExploreResult])
@explore_access
def post_explore_preview(request, payload: ExplorePreviewRequest):
    """Return one ordered, filtered batch and an optional signed continuation."""
    data = explore.preview(
        request.explore_reader, request.orguser, request.explore_warehouse.pk, payload
    )
    return api_response(success=True, data=data)


@warehouse_router.post("/explore/query", response=ApiResponse[ExploreQueryResult])
@explore_sql_access
def post_explore_query(request, payload: ExploreQueryRequest):
    """Run a single bounded query under the active organization's SQL permission."""
    data = explore.query(
        request.explore_reader,
        request.orguser,
        request.explore_warehouse,
        payload.sql,
        cursor=payload.cursor,
        offset=payload.offset,
        page_token=payload.page_token,
    )
    return api_response(success=True, data=data)


async def _async_csv_chunks(file):
    # Django otherwise converts a synchronous file iterator into a list under ASGI.
    read = sync_to_async(file.read)
    while chunk := await read(64 * 1024):
        yield chunk


@warehouse_router.post("/explore/query/download")
@explore_sql_access
def post_explore_query_download(request, payload: ExploreQueryDownloadRequest):
    """Export a truncated query under the active organization's SQL permission."""
    return _explore_csv_response(
        request,
        "query-results.csv",
        explore.write_query_csv,
        request.orguser,
        request.explore_warehouse,
        payload,
    )


def _explore_csv_response(request, filename, write_csv, *args):
    # Finish the query before committing HTTP 200, so a late warehouse error
    # cannot leave the user with a partial CSV. FileResponse closes the anonymous
    # temporary file when the response is completed or interrupted.
    output = TemporaryFile(mode="w+", encoding="utf-8", newline="")
    try:
        write_csv(request.explore_reader, *args, output)
        output.seek(0)
        binary = output.detach()
    except BaseException:
        output.close()
        raise
    response = FileResponse(
        binary,
        as_attachment=True,
        filename=filename,
        content_type="text/csv; charset=utf-8",
    )
    if isinstance(request, ASGIRequest):
        response.streaming_content = _async_csv_chunks(binary)
    response["Cache-Control"] = "private, no-store"
    return response


@warehouse_router.get("/tables/{schema_name}")
@warehouse_access
def get_table(request, schema_name: str):
    """Fetches table names from a warehouse"""
    if request.explore_reader:
        return sorted(
            name for schema, name in request.explore_reader.tables() if schema == schema_name
        )
    return get_warehouse_data(request, "tables", schema_name=schema_name)


@warehouse_router.get("/schemas")
@warehouse_access
def get_schema(request):
    """Fetches schema names from a warehouse"""
    if request.explore_reader:
        return sorted({schema for schema, _ in request.explore_reader.tables()})
    return get_warehouse_data(request, "schemas")


@warehouse_router.get("/table_columns/{schema_name}/{table_name}")
@warehouse_access
def get_table_columns(request, schema_name: str, table_name: str):
    """Fetches column names for a specific table from a warehouse"""
    if request.explore_reader:
        return [
            {"name": col.name, "data_type": col.data_type}
            for col in request.explore_reader.columns(schema_name, table_name)
        ]
    return get_warehouse_data(
        request, "table_columns", schema_name=schema_name, table_name=table_name
    )


@warehouse_router.get("/column-values/{schema_name}/{table_name}/{column_name}")
@warehouse_access
def get_column_values(request, schema_name: str, table_name: str, column_name: str):
    """Fetches distinct values for a specific column from a table using query builder"""
    if request.explore_reader:
        return explore.column_values(request.explore_reader, schema_name, table_name, column_name)
    orguser = request.orguser
    org = orguser.org

    org_warehouse = OrgWarehouse.objects.filter(org=org).first()
    if not org_warehouse:
        raise HttpError(404, "Please set up your warehouse first")

    try:
        from ddpui.core.datainsights.query_builder import AggQueryBuilder

        # Use query builder to fetch distinct column values
        query_builder = AggQueryBuilder()

        # Set the table to select from
        query_builder.fetch_from(table_name, schema_name, UNRESTRICTED)

        # Select distinct values from the column
        from sqlalchemy import column, func, text, and_

        # Add the column with DISTINCT
        query_builder.add_column(func.distinct(column(column_name)))

        # Add filters to exclude null and empty values
        filters = [
            text(f"{column_name} IS NOT NULL"),
            text(f"TRIM(CAST({column_name} AS TEXT)) != ''"),
        ]
        query_builder.where_clause(and_(*filters))

        # Order and limit results - fix the method signature
        query_builder.order_cols_by([(column_name, "asc")])
        query_builder.limit_rows(500)

        # Execute query
        wclient = dbtautomation_service._get_wclient(org_warehouse)
        sql_stmt = query_builder.build()
        compiled_stmt = sql_stmt.compile(
            bind=wclient.engine, compile_kwargs={"literal_binds": True}
        )
        results = wclient.run_query(str(compiled_stmt))

        if results and len(results) > 0:
            # Extract the column values from the query results, filter out empty strings
            column_values = [
                str(row[column_name])
                for row in results
                if row[column_name] is not None and str(row[column_name]).strip() != ""
            ]
            return column_values
        return []
    except Exception as e:
        logger.error(
            f"Failed to fetch column values for {schema_name}.{table_name}.{column_name}: {e}"
        )
        raise HttpError(500, f"Failed to fetch column values: {str(e)}")


@warehouse_router.get("/table_data/{schema_name}/{table_name}")
@warehouse_access
def get_table_data(
    request,
    schema_name: str,
    table_name: str,
    page: int = 1,
    limit: int = 10,
    order_by: str = None,
    order: int = 1,
):
    """Fetches data from a specific table in a warehouse"""
    if request.explore_reader:
        return explore.table_rows(
            request.explore_reader, schema_name, table_name, page, limit, order_by, order
        )
    return get_warehouse_data(
        request,
        "table_data",
        schema_name=schema_name,
        table_name=table_name,
        page=page,
        limit=limit,
        order_by=order_by,
        order=order,
    )


@warehouse_router.get("/table_count/{schema_name}/{table_name}")
@warehouse_access
def get_table_count(request, schema_name: str, table_name: str):
    """Fetches the total number of rows for a specified table."""
    if request.explore_reader:
        return {"total_rows": explore.table_count(request.explore_reader, schema_name, table_name)}
    try:
        org_user = request.orguser
        org_warehouse = OrgWarehouse.objects.filter(org=org_user.org).first()

        client = dbtautomation_service._get_wclient(org_warehouse)
        total_rows = client.get_total_rows(schema_name, table_name)
        return {"total_rows": total_rows}
    except Exception as e:
        logger.error(f"Failed to fetch total rows for {schema_name}.{table_name}: {e}")
        raise HttpError(500, f"Failed to fetch total rows for {schema_name}.{table_name}")


@warehouse_router.get("/dbt_project/json_columnspec/")
@has_permission(["can_view_warehouse_data"])
def get_json_column_spec(request, source_schema: str, input_name: str, json_column: str):
    """Get the json column spec of a table in a warehouse"""
    orguser = request.orguser
    org = orguser.org

    org_warehouse = OrgWarehouse.objects.filter(org=org).first()
    if not org_warehouse:
        raise HttpError(404, "Please set up your warehouse first")

    if not all([source_schema, input_name, json_column]):
        raise HttpError(400, "Missing required parameters")

    json_columnspec = dbtautomation_service.json_columnspec(
        org_warehouse, source_schema, input_name, json_column
    )
    return json_columnspec


@warehouse_router.get("/v1/table_data/{schema_name}/{table_name}")
@warehouse_access
def get_warehouse_table_columns_spec(request, schema_name: str, table_name: str):
    """
    Get the json column(s) spec of a table in a warehouse
    This fetches table data using the sqlalchemy engine client
    """
    orguser = request.orguser
    org = orguser.org

    org_warehouse = OrgWarehouse.objects.filter(org=org).first()
    if not org_warehouse:
        raise HttpError(404, "Please set up your warehouse first")

    if request.explore_reader:
        request.explore_reader.columns(schema_name, table_name)
        credentials = secretsmanager.retrieve_warehouse_credentials(org_warehouse)
        wclient = WarehouseFactory.connect(credentials, wtype=org_warehouse.wtype)
        return wclient.get_table_columns(schema_name, table_name)

    credentials = secretsmanager.retrieve_warehouse_credentials(org_warehouse)

    try:
        wclient = WarehouseFactory.connect(credentials, wtype=org_warehouse.wtype)

        cols = wclient.get_table_columns(schema_name, table_name)
        return cols
    except sqlalchemy.exc.NoSuchTableError:
        raise HttpError(404, "Table not found")
    except Exception as err:
        logger.error(err)
        raise HttpError(500, str(err))


@warehouse_router.post("/insights/metrics/")
@warehouse_access
def post_data_insights(request, payload: RequestorColumnSchema):
    """
    Run all the require queries to fetch insights for a column
    Will also save to redis results as queries are processed
    """
    orguser = request.orguser
    org = orguser.org

    org_warehouse = OrgWarehouse.objects.filter(org=org).first()
    if not org_warehouse:
        raise HttpError(404, "Please set up your warehouse first")

    if request.explore_reader:
        columns = request.explore_reader.columns(payload.db_schema, payload.db_table)
        require_column(columns, payload.column_name)

    try:
        task_id = issue_insights_id(orguser)

        taskprogress = InsightsProgress(task_id)
        taskprogress.add(
            {
                "message": "Fetching insights",
                "status": GenerateResult.RESULT_STATUS_FETCHING,
                "results": [],
            }
        )

        poll_for_column_insights.delay(
            org_warehouse.id, payload.model_dump(), task_id, use_reader=bool(request.explore_reader)
        )

        return {"task_id": task_id}
    except Exception as err:
        logger.error(err)
        raise HttpError(500, str(err))


@warehouse_router.get("/download/{schema_name}/{table_name}")
@warehouse_access
def get_download_warehouse_data(request, schema_name: str, table_name: str):
    """Stream and download data from a table in the warehouse"""

    if request.explore_reader:
        return _explore_csv_response(
            request,
            f"{schema_name}__{table_name}.csv",
            explore.write_table_csv,
            schema_name,
            table_name,
        )

    orguser = request.orguser
    org = orguser.org

    org_warehouse = OrgWarehouse.objects.filter(org=org).first()
    if not org_warehouse:
        raise HttpError(404, "Please set up your warehouse first")

    def fetch_page(page, page_size=30000):
        return get_warehouse_data(
            request,
            "table_data",
            schema_name=schema_name,
            table_name=table_name,
            page=page,
            limit=page_size,
            order_by=None,
            order=1,
        )

    # Check grants and fetch the first page before committing streaming response headers.
    first = fetch_page(1)
    fields = list(first[0]) if first else []

    def stream_warehouse_data():
        with StringIO() as output:
            writer = csv.DictWriter(output, fieldnames=fields)
            if fields:
                writer.writeheader()
            page, data = 1, first
            while data:
                writer.writerows(data)
                yield output.getvalue()
                output.truncate(0)
                output.seek(0)
                page += 1
                data = fetch_page(page)
            if not first:
                yield output.getvalue()

    response = StreamingHttpResponse(
        stream_warehouse_data(), content_type="application/octet-stream"
    )
    response["Content-Disposition"] = f"attachment; filename={schema_name}__{table_name}.csv"

    return response


@warehouse_router.post("/ask/")
@has_permission(["can_view_warehouse_data"])
def post_warehouse_prompt(request, payload: AskWarehouseRequest):
    """
    Ask the warehouse a question/prompt on a result set and get a response from llm service
    Be default a new session will be saved
    """
    stmts = sqlparse.parse(payload.sql)

    if len(stmts) > 1:
        raise HttpError(400, "Only one query is allowed")

    if len(stmts) == 0:
        raise HttpError(400, "No query provided")

    if not stmts[0].get_type() == "SELECT":
        raise HttpError(400, "Only SELECT queries are allowed")

    orguser: OrgUser = request.orguser
    org = orguser.org

    org_warehouse = OrgWarehouse.objects.filter(org=org).first()
    if not org_warehouse:
        raise HttpError(404, "Please set up your warehouse first")

    # limit the records going to llm
    limit = float("inf")
    limit_found = False
    for stmt in stmts:
        for token in stmt.tokens:
            if not limit_found and token.ttype is Keyword and token.value.upper() == "LIMIT":
                limit_found = True
            if limit_found and token.ttype is Token.Literal.Number.Integer:
                limit = int(token.value)
                break

    if limit_found and limit > LIMIT_ROWS_TO_SEND_TO_LLM:
        raise HttpError(
            400,
            f"Please make sure the limit in query is less than {LIMIT_ROWS_TO_SEND_TO_LLM}",
        )

    if not limit_found:
        logger.info(f"Setting LIMIT {LIMIT_ROWS_TO_SEND_TO_LLM} to the query")
        payload.sql = f"{payload.sql} LIMIT {LIMIT_ROWS_TO_SEND_TO_LLM}"

    try:
        task = summarize_warehouse_results.apply_async(
            kwargs={
                "orguser_id": orguser.id,
                "org_warehouse_id": org_warehouse.id,
                "sql": payload.sql,
                "user_prompt": payload.user_prompt,
            },
        )

        # set progress in redis to poll on
        SingleTaskProgress(task.id, 60 * 10)

        return {"request_uuid": task.id}
    except Exception as error:
        logger.exception(error)
        raise HttpError(400, "failed to summarize warehouse results") from error


@warehouse_router.post("/ask/{new_session_id}/save")
@has_permission(["can_view_warehouse_data"])
def post_save_warehouse_prompt_session(
    request, new_session_id: str, payload: SaveLlmSessionRequest
):
    """Saving the llm session generated from warehouse prompt. Saving here means attaching it to a name"""
    orguser: OrgUser = request.orguser
    org = orguser.org

    new_session = LlmSession.objects.filter(
        session_id=new_session_id,
        org=org,
        session_type=LlmAssistantType.LONG_TEXT_SUMMARIZATION,
    ).first()

    if not new_session:
        raise HttpError(404, "Session not found")

    if payload.overwrite and not payload.old_session_id:
        raise HttpError(400, "session to overwrite is required")

    # delete the old session if overwrite is true
    if payload.overwrite:
        old_session = LlmSession.objects.filter(
            session_id=payload.old_session_id,
            org=org,
            session_type=LlmAssistantType.LONG_TEXT_SUMMARIZATION,
        ).first()
        # since its overwriting the old session, we need to keep/persist the orguser (created_by)
        new_session.orguser = old_session.orguser

        if old_session:
            old_session.delete()
            logger.info(f"Deleted the old session llm analysis {payload.old_session_id}")

    if new_session.session_status == LlmSessionStatus.RUNNING:
        raise HttpError(400, "Session is still in progress")

    new_session.session_name = payload.session_name
    new_session.updated_by = orguser
    new_session.save()

    return {"success": 1}


@warehouse_router.post("/ask/{session_id}/feedback")
@has_permission(["can_view_warehouse_data"])
def post_feedback_llm_session(request, session_id: str, payload: LlmSessionFeedbackRequest):
    """Feedback"""
    orguser: OrgUser = request.orguser
    org = orguser.org

    session = LlmSession.objects.filter(
        session_id=session_id,
        org=org,
        session_type=LlmAssistantType.LONG_TEXT_SUMMARIZATION,
    ).first()

    if not session:
        raise HttpError(404, "Session not found")

    session.feedback = payload.feedback
    session.save()

    return {"success": 1}


@warehouse_router.get("/ask/sessions")
@has_permission(["can_view_warehouse_data"])
def get_warehouse_llm_analysis_sessions(
    request,
    limit: int = 10,
    offset: int = 0,
):
    """
    Get all saved sessions with a session_name for the user
    """
    orguser: OrgUser = request.orguser
    org = orguser.org

    sessions = (
        LlmSession.objects.filter(
            org=org,
            session_name__isnull=False,  # fetch only saved sessions
            session_type=LlmAssistantType.LONG_TEXT_SUMMARIZATION,
        )
        .select_related("orguser__user")
        .order_by("-updated_at")[offset : offset + limit]
    )

    # can be optimized
    total_count = LlmSession.objects.filter(
        org=org,
        session_name__isnull=False,  # fetch only saved sessions
        session_type=LlmAssistantType.LONG_TEXT_SUMMARIZATION,
    ).count()

    return {
        "limit": limit,
        "offset": offset,
        "total_rows": total_count,
        "rows": [
            {
                "session_id": session.session_id,
                "session_name": session.session_name,
                "session_status": session.session_status,
                "request_uuid": session.request_uuid,
                "request_meta": session.request_meta,
                "assistant_prompt": session.assistant_prompt,
                "response": session.response,
                "created_at": session.created_at,
                "updated_at": session.updated_at,
                "created_by": {
                    "email": session.orguser.user.email,
                },
                "updated_by": (
                    {
                        "email": session.updated_by.user.email,
                    }
                    if session.updated_by
                    else None
                ),
            }
            for session in sessions
        ],
    }


@warehouse_router.get("/sync_tables")
@warehouse_access
def get_warehouse_schemas_and_tables(request, fresh: int = 0):
    """
    Get all tables under all schemas in the warehouse
    Read from warehouse directly if no cache is found
    """
    if request.explore_reader:
        # Return only this reader's tables. The ingestion cache uses different grants.
        return explore.list_tables(request.explore_reader, request.explore_warehouse)

    orguser: OrgUser = request.orguser
    org = orguser.org

    org_warehouse = OrgWarehouse.objects.filter(org=org).first()
    if not org_warehouse:
        raise HttpError(404, "Please set up your warehouse first")

    res = []
    cache_key = f"{org.slug}_warehouse_tables"
    redis_client = RedisClient.get_instance()
    try:
        # fetch & set response in redis asynchronously
        if redis_client.exists(cache_key) and not fresh:
            logger.info("Fetching warehouse tables from cache")
            res = json.loads(redis_client.get(cache_key))
            threading.Thread(
                target=fetch_warehouse_tables, args=(request, org_warehouse, cache_key)
            ).start()
        else:
            logger.info("Fetching warehouse tables directly")
            res = fetch_warehouse_tables(request, org_warehouse, cache_key)

    except Exception as err:
        logger.error("Failed to fetch data from the warehouse - %s", err)
        raise HttpError(500, "Failed to fetch data from the warehouse") from err

    return res
