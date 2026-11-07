import { homedir, userInfo } from "node:os";
import { expect, it } from "vitest";
import { configDir } from "../src/device.js";

it("keeps config under a temp home, never the real one", () => {
  const real = userInfo().homedir;
  expect(homedir()).not.toBe(real);
  expect(configDir().startsWith(real + "/") || configDir().startsWith(real + "\\")).toBe(false);
});
