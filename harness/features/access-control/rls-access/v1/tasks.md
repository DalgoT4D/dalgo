# Row Access + Members View-Only — Tasks

Plan: [plan.md](plan.md). Section numbers (§) point there.

Status legend: `[ ]` todo · `[~]` in progress · `[x]` done

---

## M0 — Access-check fixes (§5.10)

- [x] `@has_access(CHART, VIEW)` on `get_chart_data_by_id` (`charts_api.py`)
- [x] `@has_access(KPI, VIEW)` on `get_kpi_data` (`kpi_api.py`)
- [x] Fix `test_ai_artifacts_render.py` to pass `chart_id=` by keyword

## M1 — Members view-only, backend + UI (§6)

- [x] **1** Remove 11 Member permissions: seed `003_role_permissions.json` + data migration `0193_member_view_only_permissions` (§6.1)
- [x] **1** Update role tests (`test_rbac_v2_roles.py`, `test_report_permissions.py`)
- [x] **2** Cap Members at View: `_cap_member` in `access_control.py` (`caller_has_direct_edit`, `get_user_access`, `get_user_access_map`, `get_access_map_for_resource`) (§6.2)
- [x] **2** Switch affected tests in `test_access_api.py` to `no_access_analyst` / `other_analyst`
- [x] **3** Member floor fixed at View: `update_access_defaults` ignores member level, Analyst floor can't be below View; migration `0194_member_floor_view` (§6.3)
- [x] **3** Roles tab: Members row fixed "View only" (`RolesTab.tsx`)
- [x] **4** Refuse Edit shares to Members (user + Member invite) in `resource_share.py` (§6.4)
- [x] **4** Members can't request Edit (`access_api.py`, `request-access-dialog.tsx`, `request-edit-pill.tsx`)
- [x] **4** Share modal offers View only for Members (`components/ui/share-modal.tsx`)
- [~] **5** `migrate_member_content` command with `--dry-run` and `--org` (§6.5)

## M2 — Row access core (§5.1–5.3, §5.9)

- [x] Models `OrgRlsSheet` (with `file_name`; table `org_rls_sheet`) + `OrgRls` (one person's rule, orguser or email; FK `sheet`; table `org_rls`) + migration `0195_org_rls` (§5.1; renamed from OrgAccessListUpload/OrgAccessListRow)
- [x] `OrgPreferences.row_access_enabled` + migration `0196_org_preferences_row_access_enabled` (§5.2)
- [x] `ROW_ACCESS` feature flag (`feature_flags.py`)
- [~] `row_scope.py`: `RowScope`, `UNRESTRICTED`, `row_access_on`, `resolve_for_orguser`, `resolve_as_member`, `for_request`, `preview_headers` (§5.2) — all but `preview_headers` (Task 9)
- [x] Exceptions: `DraftExistsError`, `DraftNotCurrentError`, `PreviewUserNotFoundError` (§5.2)
- [x] `build_condition` + `condition_for` + `coerce` (§5.3)
- [x] Schema cache: `table_columns` in Redis, 10 min (§5.3)
- [x] Clear the org's column cache on flow-run completion and on sheet upload/save
- [x] `fetch_from(table, schema, scope)` with required `scope` (§5.3)
- [~] Pass `scope` through every route and service on the data path (§5.2 table) — charts, maps, pivots, KPIs, metrics, filter values done; reports still `UNRESTRICTED` (Task 7), alerts per recipient in PR3
- [x] CSV download: scope created before `StreamingHttpResponse` (§5.2)
- [ ] Table guard `require_viewable_table` on payload routes (§5.9)
- [x] Invite backfill in `accept_invitation_v1`: email rows → orguser (§5.1 rule 4)

## M3 — Upload, review, preview, save (§5.4–5.8, §5.15)

- [~] Upload: parse, clean, link emails, store draft (§5.4) — done synchronously (`PUT /api/rls/draft/`); still to do: Celery task with progress, schema cache
- [~] Review checks 1–12 (§5.5) — 1–11 done; check 12 (dashboards on unfiltered tables) not done
- [x] Save and Discard (§5.7) — incl. invites on Save (pending invites skipped; existing Dalgo users added and linked at once)
- [x] Template download (§5.8) — live rows + blank Member rows. No column picker / `/columns/` (decided: the Admin types the column names into the CSV)
- [~] Row access page: draft bar, Save/Discard, review panel, saved list, blocking errors (§7.1)
- [ ] Preview: headers, `previewed` flag, preview endpoints, everyone-at-once (§5.6)
- [ ] Save (conditional, rollback, invites on commit) and Discard (§5.7)
- [ ] Template download (§5.8)
- [ ] `rls_api.py` router + `can_manage_row_access` permission; switch check on every endpoint (§5.15, §5.2)
- [x] Switch endpoint `PUT /api/orgpreferences/row-access` + `row_access_enabled` in `GET /api/orgpreferences/`; permission `can_manage_row_access` (super-admin, admin) in seed (§5.2)

## M4 — Webapp (§7)

- [~] Row access tab: switch, status with file name, upload, review flow, draft bar, column-change warning (§7.1) — tab + switch done (flag + `can_manage_row_access` gated, confirm on turn-off); Upload/Template buttons shown disabled until M3
- [ ] Preview mode: picker, URL params, headers, banner (§7.2)
- [ ] Locked dashboard filters for Members (§7.3)
- [ ] Empty state, chart-builder note, Member UI hiding, sharing modal warning (§7.4)
- [ ] Playwright E2E `row-access.spec.ts` (§10)

## M5 — Reports, alerts, public links (§5.11, §5.12, §5.14)

- [ ] PDF export: Redis scope token for Members, `needs_pdf_scope`, `from_pdf_token`, scope on public report routes (§5.11)
- [ ] Report data routes use `for_request` (§5.11)
- [ ] Alerts per recipient scope: `group_recipients_by_scope`, `resolve_for_external`, `compute(..., scope)`, `notify_alert_recipients(recipients=)`, `scope_label` on `AlertLog` (§5.12)
- [ ] Public-link warning: `uses_filtered_tables` in sharing modal data (§5.14)

## M6 — Launch gate (§8)

- [ ] Launch-gate route tests as scoped Member (§8 table)
- [ ] Route inventory test
- [ ] Performance check on ATECF-sized data (§9)
- [ ] User docs in `docs/`

---

## Open items

- Migration `0194`: should orgs whose Analyst floor is `no_access` be raised to `view`? (They'd get 400 on their next Save.)
- Members can see all alerts and their history (`can_view_alerts`); decide after team discussion.
