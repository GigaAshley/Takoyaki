/**
 * zoho/domains.ts — "inside the organisation" for the Zoho services: the
 * person's own email domain plus the extra domains an admin lists in the
 * service's own setting.
 */

const DOMAIN_RE = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** The admin's extra inside domains: tidied to "a.org, b.com". */
export function checkInsideDomains(value: string): { ok: true; value: string } | { ok: false; error: string } {
  const parts = value
    .split(/[\s,;]+/)
    .map((p) => p.trim().toLowerCase().replace(/^@/, ""))
    .filter(Boolean);
  const bad = parts.filter((p) => !DOMAIN_RE.test(p));
  if (bad.length > 0) return { ok: false, error: `not a mail domain: ${bad.join(", ")} (give domains like example.org)` };
  return { ok: true, value: [...new Set(parts)].join(", ") };
}

/** A stored inside-domains setting, as a list. */
export const parseDomains = (v: string) => (v ? v.split(/,\s*/).filter(Boolean) : []);

/** The domain of an address, lower-cased ("" when it has none). */
export function domainOf(address: string): string {
  const a = address.trim().toLowerCase();
  const at = a.lastIndexOf("@");
  return at < 0 ? "" : a.slice(at + 1);
}
