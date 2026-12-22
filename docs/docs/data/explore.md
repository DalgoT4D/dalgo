---
sidebar_position: 6
---

# Explore

Open **Data → Explore** to inspect your organization’s warehouse. Admins, Analysts and Super Admins can open Explore. Members can still use the dashboards and charts shared with them.

Explore uses your organization’s existing warehouse connection. You need warehouse read access to browse tables and an additional permission to run SQL and download query results. The **Data statistics** tab appears when your organization enables it.

## Browse a table

1. In **Tables**, select a table to open it. Use the arrow beside a schema to expand or collapse it. The number beside its name is the table count. Search by schema, table or `schema.table`. Clearing search restores the folders you had open.
2. Scroll in either direction or use the arrows next to the row range. Explore fetches 300 rows at a time by default, including on tables without a primary key. For very wide rows, use the page arrows to move on.
3. To skip ahead, enter a position in **Go to row** and press **Enter**. For example, enter `900001` to start at the 900,001st row in the current order. Applying a filter changes which rows are counted toward that position.
4. Select **Refresh** to return to the first batch with the current filters and sort order and update the total.

**Teal table icons** mark every open tab. The highlighted row shows the current table. Opening the SQL editor keeps the icons teal and clears the row highlight until you return to a table. Closing a tab turns its icon grey.

The range between the arrows covers all rows currently loaded in the grid. For example, when Explore holds three batches of 300 rows starting at row 8,000, the range stays at **8,000–8,899** as you scroll between those batches. The arrows still move one batch at a time. The range changes when Explore loads or releases rows. You can scroll back to load earlier rows again.

**Rows loaded** counts the rows in that range. The total can arrive later. With filters, **in table** counts the full table and **matching** counts filtered rows. **End of results** means there are no later matches.

Row numbers can change after a warehouse update. For a reproducible order, sort by a unique field or add it as the final sort. If Explore detects that adjacent pages no longer match, refresh the table. Deep jumps and sorting very large tables can take longer.

**Download CSV** on the **Data** tab exports the whole table accessible to the warehouse reader, including hidden columns and rows outside your filters.

## Inspect a table’s structure

Choose **Data statistics** to see one row per column in database order. Search by name or database type, such as `jsonb` or `numeric(14,2)`. The **Key** column identifies primary, unique and foreign keys. Expand a row to see which columns belong to a composite key and which table a foreign key references. **Nullable** tells you whether the column allows nulls. **Nulls** counts the missing values actually present.

Statistics cover the whole accessible table, including rows outside the current filters. Expand a column for more detail.

- Numeric columns show the range, mean, median and most frequent values.
- Text columns show common values, counts and character lengths. Labels longer than 256 characters end with an ellipsis. Counts use the full text.
- Boolean columns show counts and percentages. Date columns let you group counts by year, month or day.

For tables with more than 100,000 rows or 40 columns, BigQuery tables and tables with an unknown row count, choose **Calculate statistics** on the column you need. A calculation can scan the entire column. **Structure only** means the column’s type is available even though Dalgo has no summary for that type. **Refresh** reloads the schema and row count.

When you leave **Data statistics**, calculations already running can finish. Any remaining columns wait until you return.

### Copy a schema for SQL help

Select **Copy schema JSON** to copy the table name, database dialect, original column types, nullability and available keys. The copy includes all columns in database order, even when the list is sorted or narrowed by search. You can paste this JSON into a query assistant to describe the table. Dalgo only copies to your clipboard. The copy excludes row values, statistics and default expressions. Check that you can share the table and column names before pasting them into an external service.

## Sort and filter together

Select a column name to sort ascending. Select it again for descending and a third time to remove that sort. Selecting another column adds it as a tie-breaker. For example, click **status** once and **id** twice to group by status and put the largest ID first within each group.

Open **Sort** to see the numbered priority order. Choose **Then by** to add another column. Use the arrows to change priority, select **Asc** or **Desc** to reverse direction, or remove a single rule with its ×.

Open the menu next to a column name and choose **Filter**. Pick a condition, enter a value if needed and select **Apply filter**. Use **Filters** to add or remove conditions and choose how they combine.

- **Match all (AND)** is the default. For example, choose South for region and Complete for status to find completed records in the South.
- **Match any (OR)** includes records from the South and completed records from every region.
- Multiple **Equals** values on one column are alternatives. A lower and upper bound on one column always form a single range, even with **Match any**.

You can combine up to 30 filters and 30 sort columns. The warehouse applies them to the full table before returning the first batch. Changing a rule returns you to the top. Use the × in the toolbar to clear all sorts and filters together.

## Arrange columns and inspect a row

Open **Columns** to manage the layout. The checkbox shows or hides a column. The pin freezes it on the left as you scroll sideways. A filled pin marks a frozen column. Click it again to restore that column’s position, or choose **Unfreeze all**. You can also use **Freeze left** and **Unfreeze** in a column’s own menu.

Hiding a column releases its pin and keeps its sorts and filters active. Check the box again to bring it back, or choose **Show all**. **Row numbers** start off hidden and indicate the current position in the results.

Drag the right edge of a column to resize it. Double-click the edge to reset its width.

Click a cell once or focus it and press **Enter** to open **Row details** in the left pane. **Search fields in this row** matches field names and values in the selected record. The arrows move between loaded rows and clear the search. **Esc** clears a typed search. With the search empty, **Esc** returns to **Tables** and restores focus to the grid.

Select a field to read its value inline. Use **Copy** for the full returned value or drag to select part of the text. JSON has **Formatted** and **Compact** views. Copy always uses compact JSON. Row details also work in SQL results.

## Compare tables

Select another table to open a second tab. Explore has no fixed limit on the number of open tabs. Select any table with a teal icon to return to it, even if its tab is offscreen. Each tab keeps its sorts, filters, column layout, scroll position and choice of preview or statistics.

Explore keeps up to five recently closed table previews in memory for five minutes from the first fetch. Reopening one can restore its loaded rows, total, layout and position without another warehouse read. Large previews can drop out sooner. With many large tabs open, Explore can reload an inactive table at your previous position. Use **Refresh** when you need the latest data.

Drag a column by its dotted handle to move it. With the keyboard, focus the handle, press **Space**, use the left and right arrows, then press **Space** again. Press **Esc** to cancel.

Use the arrow keys on the tab strip to move between tables. Close a table with its × or press **Delete** on the focused tab. Closing the active table selects its neighbor. Closing the last active table returns focus to the search box.

## Run SQL

1. Open **SQL editor**. Select the current table’s qualified name to insert it. In an empty editor, this creates a sample query with `LIMIT 100`. Change or remove that clause when you need more rows.
2. Write one read-only `SELECT` statement. Include the schema and table names.
3. Select **Run**, or press **Ctrl + Enter** on Windows and Linux or **⌘ + Enter** on Mac.

This example counts visits by status in the local demonstration warehouse. Replace the table and column names with ones from your warehouse.

```sql
SELECT status, COUNT(*) AS visits
FROM explore_demo.training_wide
GROUP BY status
ORDER BY visits DESC, status;
```

Select **SQL editor** again to hide it and return to your last open table. Explore keeps your draft and last results in memory while you stay in the workspace. If you close that table while editing, its neighbor becomes the insertion shortcut and return destination. Closing all tables hides the shortcut.

The editor loads 1,000 rows at a time by default. Scroll, use the page arrows or enter a position in **Go to row** to reach later rows. Your SQL determines which rows are in the result. For example, with `LIMIT 2000 OFFSET 50`, result row 1 starts after the first 50 rows. Use an `ORDER BY` with a unique tie-breaker when order matters.

Select **Download results CSV** to save the result of your last successful run. Editing the SQL alone leaves the displayed results and download unchanged. Run the edited query to update them.

If the complete result fits on one page, the browser builds the CSV from those rows. For a longer result, Explore reruns the submitted query with current warehouse permissions and exports all matching rows, even from the last page. Your own `LIMIT`, `OFFSET` and `ORDER BY` still apply. Data may change between runs. If the download expires, run the query again.

Downloads use the same query timeout and warehouse cost controls. If the query times out, narrow the date range or simplify the joins and try again. Your SQL stays in the editor after an error.

The warehouse reader’s grants and native row policies determine what you can see. Explore clears open tables, results and SQL when you leave the page or change organizations. Copy any SQL you want to keep first.

---

**Related pages** · [Ingest](./ingest/index.md) · [Transform](./transform/index.md) · [Data Quality](./quality.md)
