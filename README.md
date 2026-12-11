# North Terrace Daily Task — V4.5.18 (source package)

North Terrace Daily Task is a browser-based operations board and manager workspace with recurring tasks, Cleaning Rotation, compliance, hot food, and reporting.

## V4.5.18 changes
- Cleaning Rotation: current active staff list refreshed on opening; selected assignments retained; Review & Save at top and bottom; unsaved status; manager confirmation; server-side read-back; retry-friendly failure messages.
- Following a verified Cleaning Rotation save, existing unfinished future cleaning tasks are synchronised; if this second phase fails, the UI reports the partial success rather than claiming everything completed.
- Sunday: automatic Sunday rotating-owner calculation disabled for newly planned tasks and weekly previews. Use the regular Weekly Editor and assign an active staff/assignee profile named “Rotation” to Sunday tasks if needed. The person completing a task authenticates using their own individual PIN, and the actual completer is recorded. No shared credential is required.
- Historic and completed tasks remain untouched. Previously saved pending Sunday tasks are not automatically migrated or overwritten; managers should review existing future Sunday assignments and adjust through the Day/Weekly Editor as needed.
- Obsolete Sunday rotation configuration panel/module removed. Existing stored Sunday configuration remains in Firestore for historical compatibility and is not deleted by this release.

## Structure
- `index.html`: General View; `manager.html`: manager workspace.
- `js/`: operational logic; `css/`: styling; `staff-app/`: staff views.
- `service-worker.js` and `staff-app/sw.js`: app caching.

## Deployment and checks
- Deploy the entire ZIP contents together to the existing application path, then update installed device caches.
- First validate in a non-production Firebase environment, including Firestore permissions, task persistence, new-staff assignment and completion under individual PINs.
- Check existing future Sunday task snapshots before treating the manual assignment migration as complete.
- Static checks do not establish live Firestore availability or permission correctness.
- Do not commit passwords, credential values, staff PIN values, secrets, or private operational configuration in documentation.


## V4.5.19 — Manager Reports
- Manager-only four weekly reports: Hot Food, Compliance, Hot Food Exceptions, and Compliance Exceptions.
- Monday–Sunday navigation; A4 landscape print/save PDF with overflow pagination.
- Search past records by date, staff, task/product, record type, status and record ID (up to 93 days per search).
- Reports are read-only views of existing Firestore records. A small * indicates reference thresholds or system calculations rather than actual staff observations.
- Old report navigation is hidden; historical records, compatibility code and existing sign-off locks remain unchanged.
- Staff app is unchanged. Scheduled server-side 23:30 closure remains a separate unimplemented feature.
- Production Firestore permissions and actual browser PDF layout require live verification.


## V4.5.20 Manager Report corrections
- Flexible 1-week, 2-week, calendar-month or custom report periods (up to 93 days).
- Compliance combined by check category across all dates, instead of producing separate grids for changed task times.
- Hot Food sessions numbered per day and holding temperatures associated only with the correct batch.
- All dates displayed, including no-record and future days; source/reference asterisks never imply measurement.
- Report-specific PDF print titles include selected date range; Staff App and Firestore records unchanged.
- Live browser, actual PDF pagination and Firestore permission verification are still required.


## V4.5.21 Manager reporting corrections
- For an unsubmitted Compliance task, the report shows the effective assigned staff name and scheduled time with a superscript star, not a fictitious completer.
- Submitted records continue to show actual completed-by names and actual completion timestamps.
- Checks due later today or on future dates are not marked missing prematurely.
- Missing individual answers within submitted checklists are retained as exceptions; unsubmitted tasks appear once as missing-task exceptions rather than one exception per checklist question.
- Hot Food holding readings require a recorded check time, with each reading used at most once per product/session; historical ambiguous readings are not treated as measurements.
- Report titles reflect nonweekly selected periods and redundant single-week subheadings are removed; printed superscript and staff rows are more compact.
- Staff App and historical Firestore records unchanged. Live PDF output and database record mapping should be verified in the Manager App.


## V4.5.22 candidate (not deployed to main)
- Pending Daily Safety assignments for current/future dates can reconcile from the weekday availability rota or an explicitly configured `dailySafetyRotationStaffId`, respecting effective dated Compliance overrides.
- Completed/cancelled tasks, historical dates, date-only manager overrides, changed assignees and shift covers are protected; no backdated reconstruction of the 8 December rotator.
- Unsubmitted Compliance records continue to display scheduled name/time with * instead of presenting a false completion.
- Print footnote is moved into the report header to prevent orphan-only pages; exception tables deduplicate matching entries, and unconfirmed waste uses an available system balance as an estimate.
- All changes are read-only regarding historical completed records. Validation against actual dated rota records and browser print behaviour remains required.


### V4.5.22 availability-save integration
- After Manager saves Staff Availability, automatically reconcile existing **pending** AM/PM Temperature, Daily Safety and SFBB Opening/Closing tasks for today through 90 days ahead, using their effective weekday shift assignment rules.
- Opening/AM = first available shift; Daily Safety = second distinct available staff member (with existing Sunday preference); PM/Closing = latest finishing shift. Explicit Compliance schedule overrides take precedence.
- Newly generated Compliance tasks use the same rota calculation. Completed/cancelled tasks, per-day overrides, shift covers and historical dates are excluded from automatic rewrites.
- The manager receives the count of updated assignments. Failed synchronisation is reported separately from a successfully saved availability table.
- Historical 8 December 2026 still requires a dated, audited correction; it is not silently backfilled from today's weekly availability.
- Browser PDF pagination and live Firestore permissions remain to be checked after release.


## V4.5.23 — Morning-rota assignment correction
- Daily Safety uses the **second distinct** active employee starting a shift **before midday**; if only one morning employee starts, they receive Daily Safety too.
- Monday–Friday Initial Cooking uses the **first** active employee starting a shift **before midday** from Staff Availability. The configured cooking task time (06:00 unless changed) is preserved even when that employee begins earlier.
- The old Initial Cooking saved weekday owner no longer determines automatically generated assignments; neither an afternoon-only employee nor an arbitrary workload fallback is selected when no morning starter is known.
- Manager Staff Availability Save recalculates eligible pending Compliance and Initial Cooking assignments within 90 days; explicit per-day assignments, completed/cancelled tasks and covered tasks are protected.
- Historical records are untouched. Future reports read saved assignments, preserving actual completion records.
- Live browser/Firestore reconciliation still requires confirmation following GitHub Pages publishing.


## V4.5.24 — Simple corrective action when temperature recheck still fails
- If a temperature's first reading exceeds its configured limit, require a recheck. If that recheck also exceeds the limit, require one short corrective-action choice (or Other text) and WhatsApp management-reporting confirmation before saving.
- A recovered recheck can be submitted without the extra fields. Both actual measured temperatures are retained.
- New Compliance Exception Reports distinguish recovered and still-out-of-range rechecks, showing corrective action and management confirmation for the latter. Historical records are not rewritten; older exception details remain in their prior format.
- Legacy Sunday rotation helper code remains, but general Sunday task assignments use manager-configured schedule rather than automatically applying the old rotation. Cleaning rotation of *areas* is a different feature and is unchanged.
