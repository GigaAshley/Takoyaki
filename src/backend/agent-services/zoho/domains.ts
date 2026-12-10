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

const LOCAL_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}$/;

/**
 * One plain address (local@domain), tidied to lower case, or null: never a
 * list, a display name, or anything with spaces or separators in it, so the
 * domain checked is the only one the address can reach.
 */
export function plainAddress(raw: string): string | null {
  const a = raw.trim().toLowerCase();
  const parts = a.split("@");
  if (parts.length !== 2) return null;
  const [local, domain] = parts;
  return LOCAL_RE.test(local) && DOMAIN_RE.test(domain) ? a : null;
}

/**
 * Mail providers anyone can sign up at. A person whose own address is at one
 * of these doesn't make everyone there "inside"; an admin can still list one.
 */
const OPEN_DOMAINS = new Set([
  "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "msn.com",
  "yahoo.com", "ymail.com", "aol.com", "icloud.com", "me.com", "mac.com",
  "proton.me", "protonmail.com", "pm.me", "gmx.com", "gmx.net", "mail.com",
  "zoho.com", "zohomail.com", "zohomail.eu", "zohomail.in", "yandex.com", "fastmail.com", "tutanota.com",
]);

export const isOpenDomain = (domain: string) => OPEN_DOMAINS.has(domain);

/** Inside the organisation: the person's own domain (unless anyone can sign up there) plus the admin's list. */
export function insideDomains(ownAddress: string | null, adminList: readonly string[]): string[] {
  const own = ownAddress ? domainOf(ownAddress) : "";
  return [...new Set([...(own && !isOpenDomain(own) ? [own] : []), ...adminList])];
}
