import { describe, it, expect } from "vitest";
import { makeThumbnail } from "./attachment-thumbnail";

describe("makeThumbnail", () => {
  it("skips a photo that was removed while waiting its turn", async () => {
    const file = new File([new Uint8Array(10)], "a.jpeg", { type: "image/jpeg" });
    await expect(makeThumbnail(file, () => false)).resolves.toBeNull();
  });

  it("rejects a picture that can't be decoded, without blocking the next one", async () => {
    const bad = new File([new Uint8Array(10)], "bad.jpeg", { type: "image/jpeg" });
    await expect(makeThumbnail(bad, () => true)).rejects.toBeTruthy();
    await expect(makeThumbnail(bad, () => false)).resolves.toBeNull();
  });
});
