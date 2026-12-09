import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { configDir } from "./device.js";
import { commandMissing, runCommand, type RunOptions, type Runner } from "./exec.js";
import { assertWritableStore } from "./fsedit.js";
import { NAME } from "./name.js";

export interface SecretOptions {
  platform?: NodeJS.Platform;
  run?: Runner;
  file?: string;
}

type Call = [string, string[], RunOptions?];

const ENV_PREFIX = NAME.toUpperCase().replace(/[^A-Z0-9]/g, "_");
const ENV_NAME = `${ENV_PREFIX}_SECRET_NAME`;
const ENV_SERVICE = `${ENV_PREFIX}_SECRET_SERVICE`;
const VAULT =
  "$ErrorActionPreference='Stop';" +
  "$u=New-Object System.Text.UTF8Encoding $false;[Console]::InputEncoding=$u;[Console]::OutputEncoding=$u;" +
  "[void][Windows.Security.Credentials.PasswordVault,Windows.Security.Credentials,ContentType=WindowsRuntime];" +
  "$v=New-Object Windows.Security.Credentials.PasswordVault;";
const ps = (script: string, name: string, input?: string): Call => [
  "powershell",
  ["-NoProfile", "-NonInteractive", "-Command", VAULT + script],
  { env: { ...process.env, [ENV_NAME]: name, [ENV_SERVICE]: NAME }, input },
];

const TOOLS: Partial<Record<NodeJS.Platform, { get: (n: string) => Call; set: (n: string, v: string) => Call }>> = {
  darwin: {
    get: (n) => ["security", ["find-generic-password", "-s", NAME, "-a", n, "-w"]],
    set: (n, v) => {
      if (/[\r\n]/.test(v)) throw new Error(`${n} contains a line break; the macOS keychain tool cannot take it`);
      return ["security", ["-i"], { input: `add-generic-password -U -s ${NAME} -a ${n} -w ${securityQuote(v)}\n` }];
    },
  },
  linux: {
    get: (n) => ["secret-tool", ["lookup", "service", NAME, "account", n]],
    set: (n, v) => ["secret-tool", ["store", `--label=${NAME} ${n}`, "service", NAME, "account", n], { input: v }],
  },
  win32: {
    get: (n) => ps(`try{$c=$v.Retrieve($env:${ENV_SERVICE},$env:${ENV_NAME})}catch{exit 44};$c.RetrievePassword();[Console]::Out.Write($c.Password)`, n),
    set: (n, v) => ps(`$v.Add((New-Object Windows.Security.Credentials.PasswordCredential($env:${ENV_SERVICE},$env:${ENV_NAME},[Console]::In.ReadToEnd())))`, n, v),
  },
};

// `security -i` reads commands from stdin; double quotes group, backslash escapes the next character.
export const securityQuote = (s: string) => `"${s.replace(/["\\]/g, "\\$&")}"`;

const UNAVAILABLE = /d-?bus|secret service|org\.freedesktop|keychain.*(locked|not available)|User interaction is not allowed/i;

// Where a value goes when the platform credential store is unavailable.
export const secretsFile = () => join(configDir(), "secrets.toml");
const fallbackFile = (opts: SecretOptions) => opts.file ?? secretsFile();

async function readFallback(file: string): Promise<Record<string, string>> {
  try {
    const t = parseToml(await readFile(file, "utf8")) as Record<string, unknown>;
    return Object.fromEntries(Object.entries(t).filter((e): e is [string, string] => typeof e[1] === "string"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(`${file} is not readable TOML`);
  }
}

export async function getSecret(name: string, opts: SecretOptions = {}): Promise<string | null> {
  const tool = TOOLS[opts.platform ?? process.platform];
  if (tool) {
    try {
      const [cmd, args, o] = tool.get(name);
      const r = await (opts.run ?? runCommand)(cmd, args, o);
      const v = r.stdout.replace(/\r?\n$/, "");
      if (r.status === 0 && v !== "") return v;
    } catch (e) {
      if (!commandMissing(e)) throw e;
    }
  }
  return (await readFallback(fallbackFile(opts)))[name] ?? null;
}

export interface Stored {
  store: "platform" | "file";
  file?: string;
}

export async function setSecret(name: string, value: string, opts: SecretOptions = {}): Promise<Stored> {
  const tool = TOOLS[opts.platform ?? process.platform];
  if (tool) {
    try {
      const [cmd, args, o] = tool.set(name, value);
      const r = await (opts.run ?? runCommand)(cmd, args, o);
      if (r.status === 0) return { store: "platform" };
      if (!UNAVAILABLE.test(r.stderr)) throw new Error(`${cmd} could not store ${name} (exit ${r.status})`);
    } catch (e) {
      if (!commandMissing(e)) throw e;
    }
  }
  const file = fallbackFile(opts);
  await assertWritableStore(file);
  const all = { ...(await readFallback(file)), [name]: value };
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, `${stringifyToml(all)}\n`, { mode: 0o600 });
  await chmod(tmp, 0o600);
  await rename(tmp, file);
  return { store: "file", file };
}
