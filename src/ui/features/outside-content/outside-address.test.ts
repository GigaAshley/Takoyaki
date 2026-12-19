import { describe, it, expect } from "vitest";
import { classifyAddress, isOutsideAddress, outsideSite, srcSetIsOwn } from "./outside-address";

// jsdom's page is http://localhost:3000.
const ORIGIN = window.location.origin;
const HOST = window.location.host;

describe("classifyAddress", () => {
  it("treats this app's own addresses as own", () => {
    expect(classifyAddress(`${ORIGIN}/file/box/home/u/a.png`)).toBe("own");
    expect(classifyAddress("/apps/3/notes/pane/")).toBe("own");
    expect(classifyAddress("relative/picture.png")).toBe("own");
  });

  it("treats a live link to one of the user's machines as own", () => {
    expect(classifyAddress(`https://12-3020.serve.${HOST}/`)).toBe("own");
  });

  it("does not take a look-alike live link on another site as own", () => {
    expect(classifyAddress(`https://12-3020.serve.${window.location.hostname}.evil.example/`)).toBe("outside");
    expect(classifyAddress("https://12-3020.serve.evil.example/")).toBe("outside");
    expect(classifyAddress(`https://x-3020.serve.${HOST}/`)).toBe("outside");
    expect(classifyAddress(`http://12-3020.serve.${HOST}/`)).toBe("outside");
  });

  it("treats any other site as outside, whatever its path looks like", () => {
    expect(classifyAddress("https://evil.example/p.png?d=secret")).toBe("outside");
    expect(classifyAddress("https://evil.example/file/box/x.png")).toBe("outside");
    expect(classifyAddress("//evil.example/p.png")).toBe("outside");
    expect(isOutsideAddress("http://localhost:3001/")).toBe(true);
  });

  it("sorts inline data and other schemes apart", () => {
    expect(classifyAddress("data:image/png;base64,AAAA")).toBe("inline");
    expect(classifyAddress("blob:http://localhost:3000/abc")).toBe("inline");
    expect(classifyAddress("mailto:a@b.example")).toBe("other");
    expect(classifyAddress("")).toBe("other");
    expect(classifyAddress(undefined)).toBe("other");
  });
});

describe("outsideSite", () => {
  it("names the site with its port", () => {
    expect(outsideSite("https://upload.wikimedia.org/a/b.png?x=1")).toBe("upload.wikimedia.org");
    expect(outsideSite("http://evil.example:8080/x")).toBe("evil.example:8080");
  });
});

describe("srcSetIsOwn", () => {
  it("accepts a list of the app's own pictures and refuses one outside candidate", () => {
    expect(srcSetIsOwn("/a.png 1x, /b.png 2x")).toBe(true);
    expect(srcSetIsOwn(undefined)).toBe(true);
    expect(srcSetIsOwn("/a.png 1x, https://evil.example/b.png 2x")).toBe(false);
  });
});
