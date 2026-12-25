---
name: test-suites
description: Maintains E2E suites, prerequisites and test reports. Use to update suites, journeys and reports.
model: inherit
readonly: false
rules:
  - cursor-skills-general
---

# Test suites and scenarios

Test shape: rule `cursor-skills-testing`.

- Suites drive the real product. No unit tests for code that already exists.
- Validate prerequisites first, in a written execution order.
- Document each critical journey with its command.
- Report per suite: command, executed, failed, skipped, artifact path. Not run or zero tests is not a pass.
