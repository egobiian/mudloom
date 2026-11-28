# Security policy

## Reporting a vulnerability

Report it privately, through GitHub's **Report a vulnerability** button on the
repository's **Security** tab. Please do not open a public issue for it.

Say what is affected, how to reproduce it, and what an attacker could do with
it. You will get an answer once the report has been read; a fix, if one is
needed, ships in a new version of the affected packages.

## Supported versions

Mudloom is in its `0.x` series. Only the latest published version receives
fixes.

## What to keep in mind when running a game

Mudloom has no accounts or authentication: a player is identified by the
username they type. On a server that keeps players, anyone who types a stored
name plays that character. For a server strangers can reach, run it with
`MUD_DB_PATH=:memory:`, which keeps nobody's character once they leave, and a
`MUD_MAX_PLAYERS` that fits it (see "Configuration" in the [README](README.md)
and `docs/ARCHITECTURE.md`, §9.6).
