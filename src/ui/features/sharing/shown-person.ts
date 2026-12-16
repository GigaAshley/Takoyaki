/** How to show a person: their name from the server's `names`, else their username. */
export function shownPerson(names: Record<string, string> | undefined, username: string): string {
  return names?.[username] ?? username;
}
