"""Only these messages may cross the warehouse API boundary."""


class ExploreError(Exception):
    def __init__(self, status: int, message: str):
        self.status = status
        super().__init__(message)


WAREHOUSE_UNAVAILABLE = "Warehouse connection is unavailable. Check its configuration."
ACCESS_DENIED = "Use a permitted table from the sidebar, including its schema."
QUERY_TIMEOUT = "Query timed out. Filter the data or simplify the query and try again."
INVALID_QUERY = "Invalid SQL. Check your syntax, column names and data types, then run again."
READ_ONLY = "Run one read-only SELECT statement. Writes and schema changes are not allowed."
