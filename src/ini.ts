import { NON_SPACE, rstrip, strip } from "./python-text.js";

export type IniSection = { name: string; values: Map<string, string> };

export class IniError extends Error {}

/**
 * Python's `configparser` with interpolation off, no DEFAULT section and
 * `empty_lines_in_values=False`. What it refuses is refused here too: a file
 * that one reader accepts and the other does not would mean two sets of rules.
 */
export function parseIni(text: string): IniSection[] {
  const sections: IniSection[] = [];
  const lines = text.split("\n");
  let section: { name: string; values: Map<string, string[]> } | null = null;
  const open: { name: string; values: Map<string, string[]> }[] = [];
  let value: string[] | null = null;
  let indent = 0;
  lines.forEach((line, index) => {
    const at = `line ${index + 1}`;
    const clean = strip(line);
    if (clean === "" || clean.startsWith("#") || clean.startsWith(";")) {
      // Ends the value above: an indented line after it starts something new.
      indent = Number.POSITIVE_INFINITY;
      return;
    }
    const current = line.search(NON_SPACE);
    if (section !== null && value !== null && current > indent) {
      value.push(clean);
      return;
    }
    indent = current;
    const header = /^\[([^\n]+)\]/.exec(clean);
    if (header !== null) {
      const name = header[1]!;
      if (open.some((other) => other.name === name)) {
        throw new IniError(`${at}: section [${name}] already exists`);
      }
      section = { name, values: new Map() };
      open.push(section);
      value = null;
      return;
    }
    if (section === null) {
      throw new IniError(`${at}: the file has no section header above this line`);
    }
    const split = clean.search(/[=:]/);
    const key = split < 0 ? "" : rstrip(clean.slice(0, split)).toLowerCase();
    if (key === "") throw new IniError(`${at}: expected "key = value"`);
    if (section.values.has(key)) {
      throw new IniError(`${at}: ${key} is already set in [${section.name}]`);
    }
    value = [strip(clean.slice(split + 1))];
    section.values.set(key, value);
  });
  for (const { name, values } of open) {
    sections.push({
      name,
      values: new Map(
        [...values].map(([key, parts]) => [key, rstrip(parts.join("\n"))]),
      ),
    });
  }
  return sections;
}
