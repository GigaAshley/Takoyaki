/**
 * relay-isolation/initial-placement.ts — the one-time admin step that records
 * where every agent that predates relay isolation lives.
 *
 * An admin runs it once at upgrade. For each machine it lists the agents in
 * the machine's live and archived agent folders and records each one that has
 * no record yet. After that, only agent birth writes records (un-archive finds
 * the record and must happen on that machine). Running it again only fills in
 * what is still missing — e.g. a machine that was off the first time — and
 * never moves an agent that already has a record.
 *
 * Nothing runs this automatically.
 */
import { databaseLogger } from "../utils/logger.js";
import { listAgentRecords, noteAgentConflict, recordInitialPlacement, saveRelayIsolation } from "./store.js";

export interface PlacementMachine {
  machineId: string;
  name: string;
  /** Run a command on the machine; null when it can't be reached. */
  exec(command: string): Promise<string | null>;
}

export interface PlacementDeps {
  machines(): Promise<PlacementMachine[]>;
  serverName(): Promise<string | null>;
  /** People's relay accounts and the admin account: never placed as agents. */
  notAgentAccounts(): Promise<ReadonlySet<string>>;
}

export interface PlacementReport {
  placed: Array<{ mxid: string; machineId: string }>;
  alreadyRecorded: number;
  /** Names found on more than one machine, or on a machine other than their record. */
  conflicts: Array<{ mxid: string; machineIds: string[] }>;
  /** Folder names matching a person's or the admin's account; left alone. */
  ignored: string[];
  unreachableMachines: Array<{ machineId: string; name: string }>;
}

// One line per agent folder in the live and archive folders: the folder name,
// a tab, and the relay account its relay.json names (empty if none). The
// account is normally the folder name; older agents can differ.
const LIST_AGENTS = `for d in "$HOME/fleet/identities" "$HOME/fleet/identities-archive"; do [ -d "$d" ] || continue; for f in "$d"/*/; do [ -d "$f" ] || continue; n=$(basename "$f"); u=$(sed -n 's/.*"user_id"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p' "$f/relay.json" 2>/dev/null | head -n1); printf '%s\\t%s\\n' "$n" "$u"; done; done; echo __done__`;
const NAME_RE = /^[a-z0-9][a-z0-9._=-]{0,254}$/;
const MXID_RE = /^@([a-z0-9._=\/+-]{1,255}):(.+)$/;

export async function placeExistingAgents(deps: PlacementDeps): Promise<PlacementReport> {
  const serverName = await deps.serverName();
  if (!serverName) throw new Error("relay admin login not set up");
  const notAgents = await deps.notAgentAccounts();
  const report: PlacementReport = { placed: [], alreadyRecorded: 0, conflicts: [], ignored: [], unreachableMachines: [] };

  const seen = new Map<string, { name: string; machines: Set<string> }>();
  for (const machine of await deps.machines()) {
    const out = await machine.exec(LIST_AGENTS);
    if (out === null || !out.includes("__done__")) {
      report.unreachableMachines.push({ machineId: machine.machineId, name: machine.name });
      continue;
    }
    for (const line of out.split("\n")) {
      const [rawName, rawAccount = ""] = line.split("\t");
      const name = rawName.trim();
      if (!NAME_RE.test(name)) continue;
      const account = MXID_RE.exec(rawAccount.trim());
      // relay.json's account wins when it's on this relay; otherwise the folder name.
      const mxid = account && account[2] === serverName ? account[0] : `@${name}:${serverName}`;
      const entry = seen.get(mxid) ?? { name, machines: new Set<string>() };
      entry.machines.add(machine.machineId);
      seen.set(mxid, entry);
    }
  }

  const recorded = new Map((await listAgentRecords()).map((r) => [r.mxid, r.machineId]));
  for (const [mxid, { name, machines }] of [...seen].sort(([a], [b]) => a.localeCompare(b))) {
    if (notAgents.has(mxid)) {
      report.ignored.push(mxid);
      continue;
    }
    const own = recorded.get(mxid);
    if (own !== undefined) {
      report.alreadyRecorded++;
      if ([...machines].some((m) => m !== own)) {
        const all = [...new Set([own, ...machines])].sort();
        await noteAgentConflict(mxid, all, { deferSave: true });
        report.conflicts.push({ mxid, machineIds: all });
      }
      continue;
    }
    if (machines.size > 1) {
      const all = [...machines].sort();
      await noteAgentConflict(mxid, all, { deferSave: true });
      report.conflicts.push({ mxid, machineIds: all });
      continue;
    }
    const [machineId] = machines;
    // Thousands of agents: one save at the end, not one per agent (each save writes the whole database).
    if (await recordInitialPlacement({ mxid, machineId, identityName: name }, { deferSave: true })) {
      report.placed.push({ mxid, machineId });
    }
  }

  if (report.placed.length > 0 || report.conflicts.length > 0) saveRelayIsolation("relay-isolation-initial-placement");

  databaseLogger.info("relay isolation: existing agents placed", {
    operation: "relay_isolation_initial_placement",
    placed: report.placed.length,
    alreadyRecorded: report.alreadyRecorded,
    conflicts: report.conflicts.length,
    ignored: report.ignored.length,
    unreachableMachines: report.unreachableMachines.map((m) => m.name),
  });
  return report;
}
