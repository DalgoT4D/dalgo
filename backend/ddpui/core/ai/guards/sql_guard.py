"""AST-based SQL guard for Chat with Data and Explore.

Validates LLM-generated SQL before it may touch an org's warehouse. All checks are
structural (sqlglot parse tree), never regex/keyword matching — comment tricks and
keyword-lookalike identifiers cannot bypass a node-type check.
"""

from dataclasses import dataclass, field

import sqlglot
from sqlglot import expressions as exp
from sqlglot.optimizer.normalize_identifiers import normalize_identifiers
from sqlglot.optimizer.scope import Scope, traverse_scope


class GuardError(Exception):
    """Raised when SQL fails validation. The message is written for the LLM to read
    and self-correct, so it names the violated rule."""


class ReadOnlyError(GuardError):
    """The statement would allow writes, locks or untrusted functions."""


class ScopeError(GuardError):
    """A physical source is outside the authenticated warehouse."""


# Node types that make a statement non-read-only, wherever they appear in the tree
# (a DELETE inside a CTE is still a DELETE). Built with hasattr so a sqlglot upgrade
# that renames a class fails open-loudly in tests, not silently at runtime.
_FORBIDDEN_NODE_NAMES = (
    "Insert",
    "Update",
    "Delete",
    "Merge",
    "Create",
    "Drop",
    "Alter",
    "TruncateTable",
    "Command",  # COPY, VACUUM, CALL and other verb-first statements
    "Copy",
    "Set",
    "Show",
    "Use",
    "Grant",
    "Into",  # SELECT ... INTO writes a table
    "Lock",  # SELECT ... FOR UPDATE takes row locks
    "Transaction",
    "Commit",
    "Rollback",
)
_FORBIDDEN_NODES = tuple(getattr(exp, name) for name in _FORBIDDEN_NODE_NAMES if hasattr(exp, name))

# SELECT plus set operations over SELECTs (UNION / INTERSECT / EXCEPT) — all read-only.
# exp.SetOperation is their common base in current sqlglot; exp.Union in older versions.
_ALLOWED_ROOTS = (
    (exp.Select, exp.SetOperation) if hasattr(exp, "SetOperation") else (exp.Select, exp.Union)
)


@dataclass
class GuardedSQL:
    """The validated, rewritten statement that is safe to execute."""

    sql: str
    tables: list[str] = field(default_factory=list)


def validate(
    sql: str,
    dialect: str,
    allowed_schemas: list[str],
    max_rows: int | None,
    *,
    allowed_tables: set[tuple[str, str]] | None = None,
    catalog: str | None = None,
) -> GuardedSQL:
    """Parse `sql` in the warehouse dialect and enforce the guard rules.

    Inject/clamp LIMIT for previews. Only table-scoped exports can preserve the
    statement's original row limit by explicitly passing max_rows=None.
    """
    try:
        # Unsupported commands otherwise include the SQL in parser warning logs.
        options = {"error_message_context": 0} if allowed_tables is not None else {}
        statements = sqlglot.parse(sql, dialect=dialect, **options)
    except sqlglot.errors.SqlglotError as err:
        raise GuardError(f"Could not parse SQL: {err}") from err

    # Trailing comments after a semicolon can parse as an empty Semicolon node.
    statements = [stmt for stmt in statements if not isinstance(stmt, exp.Semicolon)]
    if len(statements) != 1 or statements[0] is None:
        raise ReadOnlyError("Exactly one SQL statement is allowed")

    tree = statements[0]

    if not isinstance(tree, _ALLOWED_ROOTS):
        raise ReadOnlyError("Only SELECT statements are allowed")

    for node in tree.walk():
        if isinstance(node, _FORBIDDEN_NODES):
            raise ReadOnlyError(f"Query must be read-only — found a {node.key.upper()} operation")

    if allowed_tables is None:
        tables = referenced_tables(tree)
        _check_schemas(tables, allowed_schemas)
    else:
        try:
            tables = _check_warehouse_scope(tree, dialect, catalog, allowed_tables)
        except sqlglot.errors.OptimizeError as err:
            raise GuardError("Could not resolve table aliases") from err

    if max_rows is not None:
        _apply_limit(tree, max_rows)
    elif allowed_tables is None:
        raise GuardError("A row limit is required")

    return GuardedSQL(
        sql=tree.sql(dialect=dialect, comments=allowed_tables is None), tables=sorted(tables)
    )


def _check_warehouse_scope(
    tree: exp.Expression, dialect: str, catalog: str | None, allowed: set[tuple[str, str]]
) -> set[str]:
    """Resolve CTEs lexically and compare source identifiers as tuples, never dotted strings."""

    # Normalize a copy for scope resolution, preserving original result labels.
    tree = normalize_identifiers(tree.copy(), dialect=dialect)

    def canonical(part: exp.Identifier) -> str:
        if not isinstance(part, exp.Identifier):
            raise ScopeError("Only named warehouse tables are allowed")
        return part.name

    # Built-ins have typed nodes. Unknown functions may execute user code, acquire
    # locks or read other databases, even inside a read-only transaction.
    safe_functions = {
        "bool_and",
        "bool_or",
        "date_part",
        "extract",
        "format",
        "json_agg",
        "jsonb_agg",
        "json_build_object",
        "jsonb_build_object",
        "jsonb_typeof",
        "string_agg",
        "to_char",
        "to_json",
        "to_jsonb",
        "to_json_string",
        "typeof",
        "unnest",
    }
    for fn in tree.find_all(exp.Func):
        if isinstance(fn.parent, exp.Dot) or (
            isinstance(fn, exp.Anonymous) and fn.name.lower() not in safe_functions
        ):
            raise ReadOnlyError("Only built-in read-only functions are allowed")

    cte_uses = {
        id(node)
        for scope in traverse_scope(tree)
        for node, source in scope.selected_sources.values()
        if isinstance(source, Scope) and isinstance(node, exp.Table) and not node.db
    }
    tables = set()
    for table in tree.find_all(exp.Table):
        if id(table) in cte_uses:
            continue
        parts = [canonical(part) for part in table.parts]
        if len(parts) == 3 and parts[0] == catalog:
            parts = parts[1:]
        if len(parts) != 2 or tuple(parts) not in allowed:
            raise ScopeError("Reference a permitted schema and table")
        tables.add(".".join(parts))
    return tables


def referenced_tables(tree: exp.Expression) -> set[str]:
    """All physical tables referenced anywhere in the statement, as 'schema.table'.

    CTE aliases look like tables in the FROM clause but are not physical tables —
    an unqualified reference to a CTE alias is skipped, not schema-checked.
    """
    cte_aliases = {cte.alias_or_name for cte in tree.find_all(exp.CTE)}
    tables = set()
    for table in tree.find_all(exp.Table):
        name = table.name
        schema = table.db
        if not schema and name in cte_aliases:
            continue
        tables.add(f"{schema}.{name}" if schema else name)
    return tables


def _check_schemas(tables: set[str], allowed_schemas: list[str]) -> None:
    allowed = set(allowed_schemas)
    for ref in tables:
        if "." not in ref:
            raise GuardError(
                f"Table '{ref}' must be schema-qualified (e.g. schema.table). "
                f"Allowed schemas: {sorted(allowed)}"
            )
        schema = ref.split(".", 1)[0]
        if schema not in allowed:
            raise GuardError(
                f"Schema '{schema}' is not allowed. Allowed schemas: {sorted(allowed)}"
            )


def _apply_limit(tree: exp.Expression, max_rows: int) -> None:
    """Inject LIMIT max_rows, or clamp an existing larger LIMIT down to max_rows.
    A user-written smaller LIMIT is kept — it expresses intent ("top 5")."""
    existing = tree.args.get("limit")
    if existing is not None:
        count = (
            existing.args.get("count") if isinstance(existing, exp.Fetch) else existing.expression
        )
        if isinstance(existing, exp.Fetch) and count is None:
            count = exp.Literal.number(1)
        if isinstance(count, exp.Literal) and count.is_int:
            max_rows = min(max_rows, int(count.this))
    tree.limit(max_rows, copy=False)
