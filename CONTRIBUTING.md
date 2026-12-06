# Contributing to NCM

Bug fixes, documentation, test fixtures, and new provider integrations are welcome. You don't need permission to fork the repo or open a pull request.

- Pick a [good first issue](https://github.com/nuratix/ncm/labels/good%20first%20issue) or a [help wanted issue](https://github.com/nuratix/ncm/labels/help%20wanted). Comment if you'd like to work on it so others can coordinate.
- Start a [Discussion](https://github.com/nuratix/ncm/discussions) for questions and larger ideas. Use an [issue](https://github.com/nuratix/ncm/issues) for a reproducible bug or a specific change.
- Before reporting a bug, check for duplicates. Include the NCM version, Node.js version, billing mode, expected and actual behavior, and a small sanitized example.

## Set up and test

Use Node.js 22+ and npm. PostgreSQL is needed for database integration tests; Rust and Cargo are needed only for the pricing compiler.

```sh
npm ci
npm test
cargo test --locked --manifest-path compiler/Cargo.toml
```

To include the integration tests, set `TEST_DATABASE_URL` to an **isolated test database** and rerun `npm test`. The tests create tables and write sample data. Without this setting, the database tests are skipped. Never point the tests at production.

## Open a pull request

1. Fork the repo, branch from `main`, and keep your change focused.
2. Add or update tests for behavior changes. For provider adapters, use fake or sanitized usage fixtures; don't add live credentials or require paid API calls.
3. Link the issue, explain what changed, and list the checks you ran and any you skipped. Keep all secrets, customer data, and live payment details out of commits, issues, and logs.

Contributions included in NCM are distributed under the project's [MIT License](LICENSE).
