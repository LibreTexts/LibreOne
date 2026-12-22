# Database migrations

This project has no migration runner. `connectDatabase()` only calls
`sequelize.sync({ alter: true })` when `NODE_ENV=test`, so the test database is built
from the model decorators while every other environment is changed by hand.

This folder is the ordered record of DDL that must be applied to development, staging,
and production databases.

## Conventions

- Files are named `NNNN_short_description.sql` and applied in ascending order.
- A file is never edited after it merges. Corrections go in a new file.
- Every change here must also be reflected in the Sequelize model, so the test database
  (`sync({ alter: true })`) ends up with the same schema. Exception: column collations
  pinned by `0005_normalize_email_case.sql` are not declared on the models, since the
  application normalizes emails itself and tests assert that instead.
- Apply with `mysql -h <host> -u <user> -p <database> < migrations/NNNN_*.sql`.
  Exception: `0005_normalize_email_case.sql` is a manual, multi-pass procedure. Run it
  pass by pass from an interactive session as its header describes, never piped whole.
  Its PASS 3 locks writes to `users`, so schedule it in a low-traffic window.

## Policy versions (after `0004_policy_acceptance.sql`)

Policy versions are rows, not DDL, so they are published with a script instead of a migration.
Versions are immutable: a correction is a new version with a new `--label`.

Seed the live versions first (non-material, so nobody is prompted). Save each page's full
text to a file and pass it with `--file`:

```sh
npm run policy:publish -- --type terms_of_service --label 2020-10-15 --file tos-2020-10-15.html \
  --url https://libretexts.org/terms-of-service/ --published 2020-10-15 --effective 2020-10-15 \
  --summary "Initial Terms of Service" --by <operator>
npm run policy:publish -- --type privacy_policy --label 2021-01-01 --file pp-2021-01-01.html \
  --url https://libretexts.org/privacy --published 2021-01-01 --effective 2021-01-01 \
  --summary "Initial Privacy Policy" --by <operator>
```

## Applied

| File | Applied to dev | Applied to staging | Applied to prod |
| --- | --- | --- | --- |
| `0001_users_search_indexes.sql` | | | |
| `0002_api_user_password_write_permission.sql` | | | |
| `0003_application_anon_url.sql` | | | |
| `0004_user_avatar_source.sql` | | | |
| `0005_normalize_email_case.sql` | | | |
| `0006_event_subscriber_admin_role_and_license_flags.sql` | | | |
| `0007_policy_acceptance.sql` | | | |
| `0008_application_login_url.sql` | | | |
