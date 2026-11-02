export function mergeExclude(current: string, block: string[], marker: string): string {
  const begin = `# ${marker} managed begin\n`;
  const end = `# ${marker} managed end\n`;
  const sep = `# ${marker} separator inserted\n`;
  const start = current.indexOf(begin);
  const stop = current.indexOf(end);
  const count = (s: string) => current.split(s).length - 1;
  if ((start < 0) !== (stop < 0) || (start >= 0 && (stop < start || count(begin) !== 1 || count(end) !== 1))) {
    throw new Error(`malformed ${marker} exclude block`);
  }
  const lines = [...new Set(block)].sort().map((l) => `${l}\n`).join("");
  if (start < 0) {
    if (block.length === 0) return current;
    const needsSep = current !== "" && !current.endsWith("\n");
    return current + (needsSep ? "\n" : "") + begin + (needsSep ? sep : "") + lines + end;
  }
  let prefix = current.slice(0, start);
  const suffix = current.slice(stop + end.length);
  const hasSep = current.slice(start + begin.length).startsWith(sep);
  if (block.length === 0) {
    if (hasSep && prefix.endsWith("\n")) prefix = prefix.slice(0, -1);
    return prefix + suffix;
  }
  return prefix + begin + (hasSep ? sep : "") + lines + end + suffix;
}
