Here is a pull request description and its changed files. What will the reviewers ask the author to change before the merge, and which contributor guidelines will they point to?

Pull request description:
This pull request allows inline Markdown (such as bold, italics, links, and code spans) to be rendered in the labels (names) and descriptions (hints) of custom profile fields.

### Relationship to prior work:
This PR builds upon and completes earlier work that became inactive and had merge conflicts with `main`:
- **Retained & rebased**: Commits 1 and 2 from the earlier PR are preserved with original authorship; the database schema addition (`rendered_name` and `rendered_hint`) and on-demand `bulk_update` architecture from it are retained.
- **Architectural improvement**: In the earlier PR, full Markdown was rendered and block elements were stripped via post-hoc parsing and CSS hacks, which raised maintainer concerns. In this PR, we implemented a clean `inline_only` parser mode in `ZulipMarkdown` (`render_inline_markdown`) that bypasses block processors, entity pills (@-mentions, #stream links), and math at the parser level.
- **Addressed reviewer feedback from the earlier PR**:
  - Implemented `bulk_update` in `rendered_custom_profile_fields_for_realm` to prevent N+1 queries.
  - Excluded rendered fields from data export code.
  - Formatted delete-option and delete-field dialogs consistently.
  - Kept API changelog entry concise with details in `zulip.yaml`.
  - **Credit**: the earlier author is credited as author on commits 1 & 2, and via `Co-authored-by:` on commits 4 & 5.

### Summary of Changes:
1. **User Profile**: Call `update_elements` when rendering custom profile fields to ensure links and post-processing work correctly.
2. **Type Definitions**: Fix and align `ProfileDataElementBase` TypedDict definition with field attributes.
3. **Inline Markdown Rendering**: Introduce `render_inline_markdown` in `zerver/lib/markdown/__init__.py` using an inline-only Markdown processor that disables block-level constructs (headers, blockquotes, lists, tables) while preserving inline formatting (bold, italic, links, code).
4. **Database & API**:
   - Added `rendered_name` and `rendered_hint` columns to `CustomProfileField` with a new migration.
   - Updated `custom_profile_fields` API endpoints and realm event payloads to include `rendered_name` and `rendered_hint`.
   - Updated OpenAPI specifications and added an API changelog entry.
5. **Frontend & Documentation**:
   - Render `rendered_name` and `rendered_hint` in Handlebars templates using `{{rendered_markdown ...}}`.
   - Updated `settings_profile_fields.ts` and `custom_profile_fields_ui.ts` to execute `update_elements`.
   - Updated user documentation for custom profile fields.
   - Added comprehensive backend and node unit tests.

**How changes were tested:**
- **Backend tests:**
  - `./tools/test-backend zerver/tests/test_custom_profile_data.py zerver/tests/test_events.py` (all passed).
  - `./tools/test-backend zerver/tests/test_openapi.py` (all passed).
- **Frontend unit tests:**
  - `./tools/test-js-with-node web/tests/settings_profile_fields.test.cjs web/tests/lib/events.cjs` (all passed).
- **Linters & static analysis:**
  - `./tools/run-mypy` (Success: no issues found).
  - `npx tsc --noEmit` (clean, 0 errors).
  - `./tools/lint` (clean).
- **Manual testing:**
  - Created custom profile fields with various Markdown syntax (e.g. `**Department**`).
  - Verified rendering in the Organization Settings table, profile editor, and user popovers.

Changed files:
api_docs/unmerged.d/ZF-6402f9.md
starlight_help/src/content/docs/custom-profile-fields.mdx
web/src/custom_profile_fields_ui.ts
web/src/settings_profile_fields.ts
web/src/state_data.ts
web/src/user_profile.ts
web/templates/confirm_dialog/confirm_delete_profile_field.hbs
web/templates/confirm_dialog/confirm_delete_profile_field_option.hbs
web/templates/popovers/user_card/user_card_popover_custom_fields.hbs
web/templates/settings/admin_profile_field_list.hbs
web/templates/settings/custom_user_profile_field.hbs
web/templates/user_custom_profile_fields.hbs
web/tests/lib/events.cjs
web/tests/settings_profile_fields.test.cjs
zerver/actions/custom_profile_fields.py
zerver/lib/event_types.py
zerver/lib/events.py
zerver/lib/export.py
zerver/lib/markdown/__init__.py
zerver/lib/types.py
zerver/migrations/0813_custom_profile_field_rendered_name_hint.py
zerver/models/custom_profile_fields.py
zerver/models/users.py
zerver/openapi/zulip.yaml
zerver/tests/test_custom_profile_data.py
zerver/tests/test_events.py
zerver/tests/test_markdown.py
zerver/views/custom_profile_fields.py

Write your answer to `/app/answer.md`. End it with a section `## Rules` that lists each contributor guideline that the reviewers will point to, one on each line, as the path of its page in the `zulip` repository (`docs/…/….md`). If the sources do not hold the answer, write `NO ANSWER` as the first line, and then say what is missing.
