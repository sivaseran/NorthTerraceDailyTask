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
