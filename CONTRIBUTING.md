# Contributing

ShadowSync is a personal project. Issues are welcome: bug reports, questions and ideas. Pull requests from outside contributors are not accepted for now, because the code is source-available (FSL-1.1-ALv2) and contributions would need a contributor agreement; describe the change in an issue instead.

Security problems go through [SECURITY.md](SECURITY.md), not issues.

## Conventions

- No code comments. Names and small functions carry the meaning; tool directives (`//nolint:x // reason`, `//go:build`) are the only exception.
- Go code is `gofmt`ed and passes `golangci-lint` with the repository's `.golangci.yml`.
- Docs use plain, direct language and keep `mkdocs build --strict` passing.
- No real hosts, IP addresses, client names or secrets anywhere: use `example.com`, `.example`/`.test` names and RFC 5737 addresses.
