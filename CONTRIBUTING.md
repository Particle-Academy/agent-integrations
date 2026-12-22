# Contributing to @particle-academy/agent-integrations

Notes for anyone, human or agent, working ON this package's code. How to USE the
package is in [AGENTS.md](./AGENTS.md); what it is, is in [README.md](./README.md).
`CLAUDE.md` is a symlink to this file, so Claude Code reads these notes when it
works in this repo.

## Build and test

```bash
npm run build   # tsup
npm run dev     # tsup --watch
npm run lint    # tsc --noEmit && eslint .
npm test        # vitest run (pretest runs the build first)
```

Tests live next to the code in `__tests__/` directories under `src/` (bridges,
cowork, mcp, relay-server, dom-navigation, components, ...).

## Things tests hold you to

- **`/mcp` and `/mcp/stdio` stay headless.** `/mcp` imports no package at all
  and `/mcp/stdio` imports only Node built-ins; `src/mcp/__tests__/headless.test.ts`
  walks both import graphs.
- **Forbidden tool names.** The agent-chat and sign bridges expose no tool that
  decides, sends, signs or confirms on the human's behalf;
  `AGENT_CHAT_FORBIDDEN_TOOL_NAME` and `SIGN_FORBIDDEN_TOOL_NAME` are the
  patterns a test holds every tool name against.
- **No agent self-confirm by default.** Every bridge that stages writes takes
  `confirmBy` (default `"human"`). `src/bridges/__tests__/confirm-by.test.ts`
  holds closed tool lists, sweeps every registered tool with every yes-shaped
  argument after staging, and checks the opt-in. A new staging bridge belongs
  in that file.
- **Co-work agrees with its servers.** `src/cowork/__tests__/cowork-v1.json` and
  `cowork-limits-v1.json` are byte-identical in the PHP, Node and Python packages and pinned
  by SHA-256: change them in all four at once. Known differences from the PHP and Python
  servers: a url with U+0085 or U+180E is allowed here and refused there, and string lengths
  are counted in UTF-16 units here and in characters there.

## Changelog

Update `CHANGELOG.md` (Keep a Changelog, `[Unreleased]` at the top) in the same
commit as the change.
