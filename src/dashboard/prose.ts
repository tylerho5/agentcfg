// Runs in the browser and in tests: no imports. The server sends it as /prose.js next to /client.js.

// A run of CLI text: plain words, an ISO timestamp, or code. copy is true only for an agentcfg command that runs as written.
export type Span = { text: string } | { time: string } | { code: string; copy: boolean };

// The CLI's top-level commands; a test keeps this in step with agentcfg --help.
export const COMMAND_NAMES = new Set([
  "give", "only", "deny", "revoke", "fmt", "ignore", "unignore", "new", "adopt", "retire", "install", "group", "sync", "export-patch", "status",
  "park", "login", "restore", "explain", "matrix", "log", "import", "install-device", "source", "secret", "memory", "serve", "ui", "watch",
]);

const STOP_WORDS = new Set(["again", "then", "there", "to", "and", "on", "with", "from", "in", "once", "or", "for", "first", "here"]);
const PLACEHOLDER = /<[^<>\s]+>/;
const runnable = (command: string) => COMMAND_NAMES.has(command.split(/\s+/)[1] ?? "") && !PLACEHOLDER.test(command);

// A backticked span is code exactly as written. Outside one, "agentcfg <command>" runs to the first word that reads as prose.
export function prose(text: string): Span[] {
  const out: Span[] = [];
  const quoted = /`([^`\n]+)`/g;
  let at = 0;
  for (let m = quoted.exec(text); m; m = quoted.exec(text)) {
    bare(text.slice(at, m.index), out);
    const code = m[1]!.trim();
    out.push({ code, copy: /^agentcfg\s/.test(code) && runnable(code) });
    at = quoted.lastIndex;
  }
  bare(text.slice(at), out);
  return out.filter((s) => !("text" in s) || s.text);
}

function bare(text: string, out: Span[]) {
  const re = /(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)|\bagentcfg(?= )/g;
  let at = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m[1]) {
      out.push({ text: text.slice(at, m.index) }, { time: m[1] });
      at = re.lastIndex;
      continue;
    }
    const words: string[] = [];
    const word = /\s+(\S+)/y;
    word.lastIndex = re.lastIndex;
    let end = re.lastIndex;
    for (let w = word.exec(text); w; w = word.exec(text)) {
      const core = w[1]!.replace(/[,.;:)]+$/, "");
      if (!core || core.includes("`") || STOP_WORDS.has(core) || /^[A-Z(]/.test(core)) break;
      words.push(core);
      end = w.index + w[0].length - (w[1]!.length - core.length);
      if (core !== w[1]) break;
    }
    // "agentcfg leaves it off" is prose about the tool, not a command.
    if (!COMMAND_NAMES.has(words[0] ?? "")) continue;
    const code = `agentcfg ${words.join(" ")}`;
    out.push({ text: text.slice(at, m.index) }, { code, copy: runnable(code) });
    at = end;
    re.lastIndex = end;
  }
  out.push({ text: text.slice(at) });
}

// One button label per command: "Copy" alone, or the fewest leading words after agentcfg that tell the commands apart.
export function copyLabels(commands: string[]): string[] {
  if (commands.length === 1) return ["Copy"];
  const words = commands.map((c) => c.split(/\s+/).slice(1));
  const most = Math.max(...words.map((w) => w.length));
  for (let n = 1; n <= most; n++) {
    const labels = words.map((w) => `Copy ${w.slice(0, n).join(" ")}`);
    if (new Set(labels).size === labels.length) return labels;
  }
  return commands.map((c) => `Copy ${c}`);
}
