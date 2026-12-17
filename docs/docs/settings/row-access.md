---
sidebar_position: 3
---

# Row level security

**Row level security lets each Member see only the rows of data meant for them — for example, a field officer in Pune sees only Pune's numbers on every shared dashboard.**

You decide who sees what in a CSV sheet: one row per person, and one column for each field you want to filter by, such as `district` or `taluka`. Dalgo checks the sheet against your data, shows you what each person will see, and applies it once you save.

Row level security only applies to **Members**. Admins and Analysts always see every row.

:::note
Row level security is available to organisations on request. Contact support@dalgo.org to turn it on. Once it's available, only Admins can manage it.
:::

## Turning it on

1. Select **Settings** in the left menu, then select **Access**.
2. Select the **RLS** tab.
3. Turn on **Enable Row Level Security**.

![RLS tab with row level security turned on](/img/settings/rls_switch.png)

Turning the switch on doesn't filter anything yet. Members keep seeing all rows until you upload and save an access sheet.

## Filling in the access sheet

1. Select **DOWNLOAD TEMPLATE**.
2. Open the CSV in Excel or Google Sheets.

The template already has an `email` column listing every Member in your organisation. The first time, it also has two placeholder columns, `column1` and `column2`. Rename them to the columns in your data that you want to filter by — for example `district` and `taluka`. You can add or remove columns; you need at least one next to `email`.

Fill in each cell like this:

| You type | What the person sees |
|---|---|
| `Pune` | Only rows where that column is Pune |
| `Pune; Nashik` | Rows for Pune **and** Nashik — separate values with a semicolon |
| `*` | Every row, whatever that column says |
| *(left blank)* | Nothing from tables that have that column |

For example:

| email | district | taluka |
|---|---|---|
| priya@example.org | Pune | * |
| rahul@example.org | Pune; Nashik | Haveli |
| lead@example.org | * | * |

- **Priya** sees all of Pune.
- **Rahul** sees Haveli taluka, in Pune or Nashik.
- **lead** sees everything.

A person can have more than one row. They then see the rows allowed by each of their lines added together.

Column names don't need to match your data's capital letters: `district` matches a column called `District`. Values are matched the same way, so `pune` is saved as `Pune` if that's how your data spells it.

:::note
Once a sheet has been saved, **DOWNLOAD TEMPLATE** gives you the saved sheet, plus a blank row for any Member who isn't on it yet. Edit it and upload it again to make changes.
:::

## Uploading and reviewing

1. Select **Upload CSV** and choose your file. On later uploads, the button is **UPDATE FILE**.
2. Wait while Dalgo checks your sheet against your data. The button shows **CHECKING…**. This can take a minute; you can leave the page and come back.

![Summary and Needs attention after an upload](/img/settings/rls_review.png)

### If the file can't be used

If something stops the file from being used, Dalgo shows **The file was not saved. Fix these and upload again**, with a list of what to fix. Nothing changes for your Members. Common reasons:

- The file isn't a `.csv`, is larger than 5 MB, or isn't saved as UTF-8 text.
- There's no `email` column, no other column next to it, a column without a name, or the same column twice.
- A row has something in the `email` column that isn't an email address.
- A column, such as `ngo`, isn't in any table in your warehouse. Check the spelling of the column name.

### Summary

The **Summary** shows three numbers. Select any of them to see the details.

| Tile | What it counts |
|---|---|
| **Members scoped** | Members on the sheet who will be filtered |
| **Datasets filtered** | Tables that have at least one of your sheet's columns |
| **Dashboards affected** | Dashboards with charts or KPIs, each marked **scoped** (uses a filtered table) or **shows full** |

### Needs attention

**Needs attention** lists anything worth checking before you save. Select a line to see who or what it's about.

| Line | What it means |
|---|---|
| **admins or analysts are on the sheet** | Row level security doesn't apply to them, so they still see everything. |
| **members will see nothing** | They're Members but aren't on the sheet, so they see no rows from filtered tables. |
| **people will be invited** | They aren't in your organisation yet. They're invited as Members when you save. |
| **values were not found in the data** | A value, such as `Pnue`, isn't in your data. Dalgo suggests the closest match, such as "did you mean Pune?". |
| **people will see nothing on some tables** | Their cell is blank for a column. |
| **column won't filter** a table | A table has the column, but none of the sheet's values appear in it. |
| **Some people see more on some tables** | Some tables don't have one of your columns. See [Which tables are filtered](#which-tables-are-filtered). |
| **people see everything** | They have `*` in every column. |
| **Some values in the data aren't given to anyone** | Nobody on the sheet will see rows with these values. |

To fix anything, edit your sheet and select **UPDATE FILE**. Your saved sheet stays in place until you save the new one.

## Checking and saving

1. Select **ACCEPT & PREVIEW**. The **Member list** shows what each person will see.
2. Select a person's row to see the tables they query and the dashboards they can open.
3. Select the **eye icon** to preview as that person. Pick a dashboard to open it showing only their rows.
4. Select **SAVE & APPLY**.

![Member list with one person opened](/img/settings/rls_member_list.png)

The new sheet applies straight away. Members see their rows the next time they open a dashboard.

People on the sheet who aren't in your organisation yet get an invitation to join as Members. The button shows **SENDING INVITES…** while they go out, and uploading is paused until it finishes. If any invites can't be sent, a message lists their emails. To send them, upload and save the sheet again.

People who haven't accepted their invite yet can't be previewed. Their access starts when they accept.

To drop an upload instead of saving it, select **DISCARD**. Your saved sheet stays as it is.

:::note
Only one unsaved upload can be open at a time. If another Admin has one open, Dalgo tells you who uploaded it and when. Save or discard it first.
:::

## Which tables are filtered

Dalgo looks for your sheet's columns in each table:

| The table has… | Members see… |
|---|---|
| All of your sheet's columns | Only the rows that match their cells |
| Some of your sheet's columns | Rows that match their cells on those columns; the other columns are ignored for this table |
| None of your sheet's columns | The whole table |

If a column is renamed or removed in a transformation after you save the sheet, a yellow warning appears at the top of the RLS tab: **Some tables no longer have a column your access list uses**. Rename the column back, or upload a sheet that uses the new name.

## What follows the access sheet

| Where | What Members see |
|---|---|
| Dashboards, charts, KPIs and metrics | Only their rows |
| Dashboard filter dropdowns | Only their values |
| CSV downloads | Only their rows |
| Reports, including PDFs and report emails | Only their rows. Each Member gets a PDF with their own rows. |
| Alert emails | Each recipient's alert is worked out on their own rows. People outside Dalgo get nothing from filtered tables. |

:::warning
**Public links and Slack alerts show every row.** Anyone with a public dashboard or report link sees all the data, and Slack alerts are worked out on all rows. Turn off **Allow public sharing** in [Settings > Access > Roles](./access.md#allow-public-sharing) if Members must not see each other's data through a public link.
:::

## Turning it off

1. Turn off **Enable Row Level Security**.
2. Select **Turn off** to confirm.

Every Member sees all rows again. Your saved sheet is kept, so turning the switch back on applies it again.

---

**Next:** [Access](./access.md) · [Sharing a dashboard](../dashboards/sharing.md) · [Settings](./index.md)
