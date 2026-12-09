// The hosts a person can start agents on — the same "agent hosts" the roles
// window, New conversation and About you list. A host's own name only goes
// into conversation-level text when there is more than one of them.

import { createContext } from "react";
import type { Host, HostFolder } from "@/types/ui-types";

function isFolder(item: Host | HostFolder): item is HostFolder {
  return "children" in item;
}

/** Every host in the tree that can run agents. */
export function collectAgentHosts(tree: HostFolder | null): Host[] {
  const out: Host[] = [];
  const walk = (children: (Host | HostFolder)[]) => {
    for (const c of children) {
      if (isFolder(c)) walk(c.children);
      else out.push(c);
    }
  };
  walk(tree?.children ?? []);
  return out.filter((h) => h.canHostAgents === true);
}

/** True when the person has more than one host that can run agents. */
export function hasSeveralAgentHosts(tree: HostFolder | null): boolean {
  return collectAgentHosts(tree).length > 1;
}

/** Set by the sidebar from its host list, read by its rows: false (no host
 *  names) until the hosts are known. */
export const SeveralAgentHostsContext = createContext(false);
