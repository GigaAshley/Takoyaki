/**
 * relay-isolation/reach.ts — who can reach whom on the relay.
 *
 * Takoyaki owns every reach rule; the relay's add-on (docker/synapse/
 * takoyaki_reach.py) only looks pairs up in the list this builds. Rules:
 *
 *   - An agent reaches the other agents on its machine and the people with
 *     access to that machine.
 *   - A person reaches the agents on machines they have access to, and every
 *     other person.
 *   - Openings add agent reach, always two-way: machine↔machine, agent↔agent,
 *     agent↔machine, and "all machines" (every agent reaches every agent).
 *   - Agents on one machine, and agents on two machines with an opening
 *     between them, aren't written out pair by pair (a machine can hold a
 *     thousand agents): the list carries each agent's machine and the opened
 *     machine pairs, and the add-on and frozen.ts check those.
 *     Openings never give a person reach to a machine they lack access to.
 *   - The relay admin account is exempt. Any account not listed reaches nobody.
 *   - An agent reaches at most `reach_limit` different agents an hour; the
 *     relay counts and refuses (shape-relay-reach-limit).
 *   - Agents' accounts work only through their own machine's door (doors/):
 *     the list names each placed agent's machine, which accounts are people's,
 *     and the hash of the door key the relay checks.
 *
 * Pure: no DB, no network. Inputs come from inputs.ts.
 */

export type Opening =
  | { kind: "all" }
  | { kind: "machine-machine"; a: string; b: string }
  | { kind: "agent-agent"; a: string; b: string }
  | { kind: "agent-machine"; agent: string; machine: string };

export interface ReachInputs {
  /** Every agent account Takoyaki has placed, with the machine it lives on. */
  agents: ReadonlyArray<{ mxid: string; machineId: string }>;
  /** Every person's relay account with the machines they have access to. */
  people: ReadonlyArray<{ mxid: string; machineIds: readonly string[] }>;
  openings: readonly Opening[];
  /** The relay admin account (exempt), or null when not set up. */
  adminMxid: string | null;
  /** Takoyaki's internal directory rooms (joins unchecked, admin-only posts). */
  directoryRooms: readonly string[];
  /** sha256 (hex) of the door key, or null before there is one. */
  doorKeySha256: string | null;
  /** The most different agents one agent may reach in an hour. */
  reachLimit: number;
}

/** The list handed to the relay, minus the version stamped at hand-off. */
export interface ReachList {
  open_all: boolean;
  agents: string[];
  exempt: string[];
  directory_rooms: string[];
  reach: Record<string, string[]>;
  /** Machine pairs with an opening between them: their agents reach each other. */
  machine_links: Array<[string, string]>;
  /** People's accounts: never tied to a machine. */
  people: string[];
  /** The machine each placed agent's requests must come through. */
  machines: Record<string, string>;
  door_key_sha256?: string;
  /** The most different agents one agent may reach in an hour. */
  reach_limit: number;
}

export function computeReachList(inputs: ReachInputs): ReachList {
  const reach = new Map<string, Set<string>>();
  const touch = (x: string): Set<string> => {
    let set = reach.get(x);
    if (!set) {
      set = new Set();
      reach.set(x, set);
    }
    return set;
  };
  const link = (x: string, y: string): void => {
    if (x === y) return;
    touch(x).add(y);
    touch(y).add(x);
  };

  const agentsByMachine = new Map<string, string[]>();
  const agentMxids = new Set<string>();
  for (const { mxid, machineId } of inputs.agents) {
    agentMxids.add(mxid);
    touch(mxid);
    const list = agentsByMachine.get(machineId) ?? [];
    list.push(mxid);
    agentsByMachine.set(machineId, list);
  }
  const onMachine = (machineId: string): readonly string[] => agentsByMachine.get(machineId) ?? [];

  // An account placed as an agent gets agent reach only, never a person's too.
  const people = inputs.people.filter((p) => !agentMxids.has(p.mxid));
  for (const person of people) {
    touch(person.mxid);
    for (const machineId of person.machineIds) {
      for (const agent of onMachine(machineId)) link(person.mxid, agent);
    }
  }
  for (let i = 0; i < people.length; i++) {
    for (let j = i + 1; j < people.length; j++) link(people[i].mxid, people[j].mxid);
  }

  let openAll = false;
  const machineLinks = new Set<string>();
  for (const opening of inputs.openings) {
    switch (opening.kind) {
      case "all":
        openAll = true;
        break;
      case "machine-machine":
        if (opening.a !== opening.b) machineLinks.add(JSON.stringify([opening.a, opening.b].sort()));
        break;
      case "agent-agent":
        if (agentMxids.has(opening.a) && agentMxids.has(opening.b)) link(opening.a, opening.b);
        break;
      case "agent-machine":
        if (agentMxids.has(opening.agent)) {
          for (const y of onMachine(opening.machine)) link(opening.agent, y);
        }
        break;
    }
  }

  const sortedReach: Record<string, string[]> = {};
  for (const key of [...reach.keys()].sort()) sortedReach[key] = [...reach.get(key)!].sort();
  const machines: Record<string, string> = {};
  for (const { mxid, machineId } of [...inputs.agents].sort((a, b) => a.mxid.localeCompare(b.mxid))) {
    machines[mxid] = machineId;
  }
  return {
    open_all: openAll,
    agents: [...agentMxids].sort(),
    exempt: inputs.adminMxid ? [inputs.adminMxid] : [],
    directory_rooms: [...inputs.directoryRooms].sort(),
    reach: sortedReach,
    machine_links: [...machineLinks].sort().map((k) => JSON.parse(k) as [string, string]),
    people: people.map((p) => p.mxid).sort(),
    machines,
    ...(inputs.doorKeySha256 ? { door_key_sha256: inputs.doorKeySha256 } : {}),
    reach_limit: inputs.reachLimit,
  };
}
