import { describe, expect, it } from "vitest";
import { isPortableSetting } from "./portable-settings.js";
import { DOOR_KEY_SETTING } from "../doors/door-key.js";

describe("isPortableSetting", () => {
  it("lets ordinary instance settings travel", () => {
    for (const key of ["allow_password_login", "guac_enabled", "oidc_config", "oidc_auto_provision", "stt"]) {
      expect(isPortableSetting(key)).toBe(true);
    }
  });

  it("keeps people's key material, the door key and sign-ins in progress here", () => {
    for (const key of [
      "user_encrypted_dek_abc",
      "user_encrypted_dek_oidc_abc",
      "user_kek_salt_abc",
      "oidc_state_xyz",
      "oidc_backend_callback_xyz",
      DOOR_KEY_SETTING,
    ]) {
      expect(isPortableSetting(key)).toBe(false);
    }
  });
});
