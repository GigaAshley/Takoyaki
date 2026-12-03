/**
 * node-pin.ts — The single Node.js version every fleet host's agent user runs.
 *
 * The Node reconciler (node-reconciler.ts) moves every Linux substrate host
 * to exactly this version on each server lifetime: hosts with no Node, or any
 * other version (newer OR older, system-installed or not), get this one in
 * the box user's own folders, found first on every fleet service's PATH.
 * Bumping this string + deploying moves the whole fleet at once; moving it
 * down is a rollback and works the same way (no download while the previous
 * version is still on disk).
 *
 * ALWAYS an exact version — never "latest" / "lts". Nothing follows new
 * releases on its own; a bump is a deliberate change.
 *
 * The server never carries Node's bytes: each host fetches the official
 * build from nodejs.org and checks it against the release's published
 * SHA-256 list (see node-script.ts).
 *
 * FLOOR: whatever the desktop's Playwright MCP needs (node >= 18) — re-check
 * agent-desktop / desktop-mcp.py's pinned package on a major bump, and
 * NODE_MIN_GLIBC (node-script.ts) against the new line's BUILDING.md.
 */
export const NODE_PIN = "26.14.0";
