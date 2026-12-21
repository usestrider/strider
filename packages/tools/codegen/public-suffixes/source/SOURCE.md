# Vendored Public Suffix List

This directory holds the unchanged ICANN and private rules from the [Public Suffix List](https://publicsuffix.org/list/).
The rules are licensed under the Mozilla Public License 2.0, in [LICENSE](LICENSE).

- Release `2026-12-18_13-31-53_UTC` at [revision `12c041cdee5e0c1f58bbb79e9b5bb8866d556023`](https://github.com/publicsuffix/list/tree/12c041cdee5e0c1f58bbb79e9b5bb8866d556023).
- `public_suffix_list.dat` came from the [official download](https://publicsuffix.org/list/public_suffix_list.dat) and has SHA-256 `6b5c49ce1c462b04ebeab445561f046fba96546de629df84c0b10765015d278c`.
- `LICENSE` came from the [same revision](https://github.com/publicsuffix/list/blob/12c041cdee5e0c1f58bbb79e9b5bb8866d556023/LICENSE) with one trailing space trimmed. Its vendored SHA-256 is `3f3d9e0024b1921b067d6f7f88deb4a60cbe7a78e76c64e3f1d7fc3b779b9d04`.

Run `pnpm codegen:public-suffixes` from the repository root after updating the source files. The generator preserves
rule order and converts internationalized domains to ASCII, keeping wildcard and exception markers.
