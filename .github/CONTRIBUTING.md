# Contributing

Issues and pull requests are welcome.

`main` is the newest release. Changes are made in the source behind this repository and come with the next release; if one came from you, you are credited in [CHANGELOG.md](../CHANGELOG.md).

- One change per pull request.
- Skills must work for anyone. No credentials, private host names, IP addresses or personal paths. Your own settings go in `references/local.md` beside a skill, which is never published.
- Skills adapted from other projects need a compatible license, the upstream `LICENSE.txt` in the skill's folder and an entry in [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md).
- A new skill needs a row in the [README table](../README.md#skills) and in [docs/INSTALL.md](../docs/INSTALL.md#what-each-skill-needs).
- Check: `python3 scripts/check_install.py` copies the skill folders as [docs/INSTALL.md](../docs/INSTALL.md) says and looks for broken links.

Security reports follow [SECURITY.md](SECURITY.md). Everyone follows the [code of conduct](CODE_OF_CONDUCT.md).
