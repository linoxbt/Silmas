# Golden fixture API

A small payments API (Acme Payments) with a correct OpenAPI spec, docs and 20 tasks, used to test Silmas
itself (spec 13.3).

- `openapi/acme.yaml`: the spec.
- `docs/`: the correct documentation.
- `.silmas/`: project config and tasks.
- `defects/<name>/overlay/`: files that replace their counterparts to seed one known defect.
  `defects/<name>/expected.yaml` lists the tasks expected to regress, the verdict class and the passage
  the attribution engine should find. These stand in for the seeded-defect branches.

Defects: renamed field in prose only, removed code sample, wrong auth header name, ambiguous pagination,
outdated endpoint, contradicting pages.
