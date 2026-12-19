import ssh2 from "ssh2";

/**
 * A fresh ed25519 host key for an in-test SSH server. ssh2's generator now
 * and then emits a key its own parser rejects, so retry until it parses.
 */
export function testHostKey(): string {
  for (let i = 0; i < 10; i++) {
    const key = ssh2.utils.generateKeyPairSync("ed25519").private;
    if (!(ssh2.utils.parseKey(key) instanceof Error)) return key;
  }
  throw new Error("couldn't generate a usable test host key");
}
