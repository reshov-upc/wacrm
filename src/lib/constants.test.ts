import { describe, expect, it } from "vitest";
import pkg from "../../package.json";
import { APP_VERSION } from "./constants";

describe("APP_VERSION", () => {
  it("matches the version in package.json", () => {
    expect(APP_VERSION).toBe(pkg.version);
  });
});
