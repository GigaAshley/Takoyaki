import { describe, it, expect, vi, afterEach } from "vitest";
import { isIosDevice, primeAudioSession } from "./audio-session";

const IPHONE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";
const MAC_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";

function setDevice(userAgent: string, maxTouchPoints = 0): void {
  vi.stubGlobal("navigator", { userAgent, maxTouchPoints });
}

function stubAudio(play: () => Promise<void>): string[] {
  const srcs: string[] = [];
  vi.stubGlobal(
    "Audio",
    class {
      constructor(src: string) {
        srcs.push(src);
      }
      play = play;
    },
  );
  return srcs;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("isIosDevice", () => {
  it("is true for an iPhone and for an iPad reporting a Mac user agent", () => {
    setDevice(IPHONE_UA);
    expect(isIosDevice()).toBe(true);
    setDevice(MAC_UA, 5);
    expect(isIosDevice()).toBe(true);
  });

  it("is false for a real Mac", () => {
    setDevice(MAC_UA, 0);
    expect(isIosDevice()).toBe(false);
  });
});

describe("primeAudioSession", () => {
  it("plays a silent WAV on iOS", async () => {
    setDevice(IPHONE_UA);
    const play = vi.fn(() => Promise.resolve());
    const srcs = stubAudio(play);
    await primeAudioSession("test");
    expect(play).toHaveBeenCalledTimes(1);
    expect(srcs[0]).toMatch(/^data:audio\/wav;base64,UklGR/);
  });

  it("does nothing off iOS", async () => {
    setDevice(MAC_UA, 0);
    const play = vi.fn(() => Promise.resolve());
    stubAudio(play);
    await primeAudioSession("test");
    expect(play).not.toHaveBeenCalled();
  });

  it("resolves when iOS refuses the clip, and when the clip never settles", async () => {
    setDevice(IPHONE_UA);
    stubAudio(() => Promise.reject(new DOMException("no gesture", "NotAllowedError")));
    await expect(primeAudioSession("test")).resolves.toBeUndefined();

    vi.useFakeTimers();
    stubAudio(() => new Promise<void>(() => {}));
    const done = vi.fn();
    void primeAudioSession("test").then(done);
    await vi.advanceTimersByTimeAsync(310);
    expect(done).toHaveBeenCalled();
  });
});
