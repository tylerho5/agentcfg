import { expect, it } from "vitest";
import { listenPlan } from "../../src/dashboard/hub.js";
import { parsePolicy } from "../../src/policy/parse.js";

const policy = (dashboard: string) => {
  const { policy, errors } = parsePolicy(`[skills]\nalpha = {}\n${dashboard}`, ["alpha"]);
  return { policy, errors: errors.map((e) => `${e.location}: ${e.message}`) };
};
const HUB = `[dashboard]\nhub = "desk"\nurl = "http://desk.example.ts.net:47811/"\n`;

it("reads [dashboard] as the hub device and the origin other devices open", () => {
  expect(policy(HUB)).toEqual({ policy: expect.objectContaining({ dashboard: { hub: "desk", url: "http://desk.example.ts.net:47811" } }), errors: [] });
  expect(policy("").policy.dashboard).toBeUndefined();
});

it.each([
  ["a url with a token", `[dashboard]\nhub = "desk"\nurl = "http://desk:47811/#token=abc"\n`, "dashboard.url: url must be http://<host>:<port>, with no path, user or token"],
  ["a url with no port", `[dashboard]\nhub = "desk"\nurl = "http://desk"\n`, "dashboard.url: url must be http://<host>:<port>, with no path, user or token"],
  ["https, which the server does not speak", `[dashboard]\nhub = "desk"\nurl = "https://desk:47811"\n`, "dashboard.url: url must be http://<host>:<port>, with no path, user or token"],
  ["no hub", `[dashboard]\nurl = "http://desk:47811"\n`, "dashboard: [dashboard] needs hub, a device name, and url, where other devices open it"],
  ["an unknown key", `[dashboard]\nhub = "desk"\nurl = "http://desk:47811"\ntoken = "x"\n`, "dashboard.token: unknown key token in dashboard; allowed keys: hub, url"],
])("refuses %s", (_name, text, error) => {
  expect(policy(text).errors).toEqual([error]);
});

it("the hub listens on every interface at its url's port; another device listens on loopback only", () => {
  const { policy: p } = policy(HUB);
  expect(listenPlan(p, "desk", {})).toEqual({ host: undefined, port: 47811, hub: { device: "desk", url: "http://desk.example.ts.net:47811" } });
  expect(listenPlan(p, "desk", { host: "100.64.0.7", port: 9000 })).toMatchObject({ host: "100.64.0.7", port: 9000 });
  expect(listenPlan(p, "laptop", {})).toMatchObject({ host: "127.0.0.1", port: 47811 });
  expect(listenPlan(p, "laptop", { host: "0.0.0.0" })).toEqual({ refused: expect.stringContaining("names desk as the hub") });
  const { policy: none } = policy("");
  expect(listenPlan(none, "laptop", { host: "::1" })).toMatchObject({ host: "::1" });
  expect(listenPlan(none, "laptop", { host: "192.168.1.20" })).toEqual({ refused: expect.stringContaining("No device is the dashboard hub") });
});
