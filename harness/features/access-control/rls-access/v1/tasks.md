# Row Access + Members View-Only — Tasks

Plan: [plan.md](plan.md). Section numbers (§) point there.

Status legend: `[ ]` todo · `[~]` in progress · `[x]` done

---

## M0 — Access-check fixes (§5.10)

- [x] `@has_access(CHART, VIEW)` on `get_chart_data_by_id` (`charts_api.py`)
- [x] `@has_access(KPI, VIEW)` on `get_kpi_data` (`kpi_api.py`)
- [x] Fix `test_ai_artifacts_render.py` to pass `chart_id=` by keyword

## M1 — Members view-only, backend + UI (§6)

- [x] **1** Remove 11 Member permissions: seed `003_role_permissions.json` + data migration `0193_member_view_only` (§6.1)
- [x] **1** Update role tests (`test_rbac_v2_roles.py`, `test_report_permissions.py`)
- [x] **2** Cap Members at View: `_cap_member` in `access_control.py` (`caller_has_direct_edit`, `get_user_access`, `get_user_access_map`, `get_access_map_for_resource`) (§6.2)
- [x] **2** Switch affected tests in `test_access_api.py` to `no_access_analyst` / `other_analyst`
- [x] **3** Member floor fixed at View: `update_access_defaults` ignores member level, Analyst floor can't be below View; same migration `0193_member_view_only` (§6.3)
- [x] **3** Roles tab: Members row fixed "View only" (`RolesTab.tsx`)
- [x] **4** Refuse Edit shares to Members (user + Member invite) in `resource_share.py` (§6.4)
- [x] **4** Members can't request Edit (`access_api.py`, `request-access-dialog.tsx`, `request-edit-pill.tsx`)
- [x] **4** Share modal offers View only for Members (`components/ui/share-modal.tsx`)
- [~] **5** (PR3) `migrate_member_content` command with `--dry-run` and `--org` (§6.5)

## M2 — Row access core (§5.1–5.3, §5.9)

- [x] Models `OrgRlsSheet` (with `file_name`; table `org_rls_sheet`) + `OrgRls` (one person's rule, orguser or email; FK `sheet`; table `org_rls`) + migration `0194_org_rls` (§5.1; renamed from OrgAccessListUpload/OrgAccessListRow)
- [x] `OrgPreferences.row_access_enabled` + same migration `0194_org_rls` (§5.2)
- [x] `ROW_ACCESS` feature flag (`feature_flags.py`)
- [x] `row_scope.py`: `RowScope`, `UNRESTRICTED`, `row_access_on`, `resolve_for_orguser`, `resolve_as_member`, `resolve_for_external`, `for_request`, `preview_headers` (§5.2)
- [x] Exceptions: `DraftExistsError`, `DraftNotCurrentError`, `PreviewUserNotFoundError` (§5.2)
- [x] `build_condition` + `condition_for` + `coerce` (§5.3)
- [x] Schema cache: `table_columns` in Redis, 10 min (§5.3)
- [x] Clear the org's column cache on flow-run completion and on sheet upload/save
- [x] `fetch_from(table, schema, scope)` with required `scope` (§5.3)
- [x] Pass `scope` through every route and service on the data path (§5.2 table) — charts, maps, pivots, KPIs, metrics, filter values, reports on screen, alerts. Report PDF still all rows (M5, PR3)
- [x] CSV download: scope created before `StreamingHttpResponse` (§5.2)
- [x] Invite backfill in `accept_invitation_v1`: email rows → orguser (§5.1 rule 4)

## M3 — Upload, review, preview, save (§5.4–5.8, §5.15)

- [x] Upload: parse, clean, link emails, store draft (§5.4) — the review runs in a Celery task with progress, one per org through a Redis lock. Schema cache dropped: measured ~1 s gain.
- [~] Review checks 1–12 (§5.5) — 1–11 done; check 12 (dashboards on unfiltered tables) not done
- [x] Save and Discard (§5.7) — incl. invites on Save (pending invites skipped; existing Dalgo users added and linked at once)
- [x] Template download (§5.8) — live rows + blank Member rows. No column picker / `/columns/` (decided: the Admin types the column names into the CSV)
- [~] Row access page: draft bar, Save/Discard, review panel, saved list, blocking errors (§7.1)
- [x] Preview: headers (Admins only), preview page, dashboard check (§5.6) — `previewed` flag removed (a first list no longer needs a preview); everyone-at-once table cut
- [x] Switch endpoint `PUT /api/orgpreferences/row-access` + `row_access_enabled` in `GET /api/orgpreferences/`; permission `can_manage_row_access` (super-admin, admin) in seed (§5.2)

## M4 — Webapp (§7)

- [x] Row access tab: switch, status with file name, upload, review flow, summary popups, draft bar, discard confirm (§7.1)
- [x] Preview mode: eye icon in the member list, dashboard picker, preview page with banner, headers (§7.2)
- [x] Dashboard filters for Members (§7.3) — dropdowns already show only their values. Not needed: clearing saved defaults (the filter dialog can no longer set defaults)
- [x] (PR3) Chart-builder note "Members will see this table in full" (§7.4) — `GET /api/rls/table-status/`, `RowAccessTableNote` on new chart, chart data source and map data source
- [ ] Empty state "No data for your access" (§7.4) — skipped for v1 (not in spec v3); revisit after pilot feedback
- [x] (PR3) Column-change warning on the Row access page (§7.1, §5.13) — computed on each page load from the saved list's tables; a table that lost a scope column is filtered on the ones left, or shown in full. No email
- [ ] (PR3) Playwright E2E `row-access.spec.ts` (§10)

## M5 — Reports, alerts, public links (§5.11, §5.12, §5.14)

- [x] (PR3) PDF export, download and email (§5.11) — no Redis token: the render sends `X-Row-Access-Pdf-As` (orguser id or `external`), trusted only with `X-Render-Secret`; the 6 public report routes use `row_scope.for_pdf_render`. Email makes one PDF per recipient group (full access shared, each Member their own, outside emails shared with no rows)
- [ ] PDF print layout skips KPI items (`print-layout.tsx` has no `kpi` case) — existing bug, not row access; left for later
- [x] Report data routes use `for_request`; frozen KPI periods/RAG status no longer sent (§5.11)
- [x] Alerts per recipient scope: `group_recipients_by_scope`, `resolve_for_external`, `compute(..., scope)`, `notify_alert_recipients(recipients=)` (§5.12) — scope saved in the AlertLog snapshot instead of a `scope_label` column; history shows each viewer only runs over their rows; Slack posts all rows
- [x] Public-link warning (§5.14) — not needed: the existing share-modal security notice already warns that anyone with the link sees the data

## M6 — Launch gate (§8)

- [x] (PR3) Launch-gate route tests as scoped Member (§8 table) — every scoped route has a test in `tests/core/rls/`; one-time review of all 71 Member-reachable routes found none returning warehouse rows without a scope (Superset dashboards out of scope, spec §8)
- [ ] Route inventory test — skipped; new routes rely on review
- [ ] (PR3) Performance check on ATECF-sized data (§9)
- [x] (PR4) User docs in `docs/` — `settings/row-access.md` with 3 screenshots, sidebar and Settings index entries, "Learn how it works" link on the RLS tab

## M7 — Audit log (§5.16)

- [x] (PR4) `ROW_ACCESS` audit resource type + migration — `0195_alter_auditlog_resource_type`, no SQL
- [x] (PR4) Log `uploaded`, `saved`, `invites_sent`, `discarded`, `turned_on` / `turned_off` — `core/rls/audit_log.py`; upload/save/discard in `access_list_service`, invites in the task, on/off in `update_row_access`
- [x] (PR4) Tests (§10, audit log) — `test_upload_save_and_discard_are_audit_logged`, `test_invite_task_is_audit_logged_with_failed_emails`
- [ ] ~~`GET /api/rls/history/` and History section on the Row access page~~ — not needed: audit logs are write-only in Dalgo

---

## Open items

- Migration `0194`: should orgs whose Analyst floor is `no_access` be raised to `view`? (They'd get 400 on their next Save.)
- Review check 12 (dashboards Members can open that use unfiltered tables) and upload as a Celery task with progress: not assigned to a PR yet.
