// The settings file is shared with a Python program. These helpers follow Python
// where JavaScript differs, so that both read the same file the same way.

const SPACE =
  "\\t-\\r\\x1c-\\x20\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const LEADING = new RegExp(`^[${SPACE}]+`);
const TRAILING = new RegExp(`[${SPACE}]+$`);
export const NON_SPACE = new RegExp(`[^${SPACE}]`);
const SPACES = new RegExp(`[${SPACE}]+`);

export function rstrip(text: string): string {
  return text.replace(TRAILING, "");
}

export function strip(text: string): string {
  return rstrip(text.replace(LEADING, ""));
}

export function words(text: string): string[] {
  return text.split(SPACES).filter((word) => word !== "");
}

const escapeRegExp = (text: string) =>
  text.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&");

/** The body of a `[...]` pattern as a character class, split into ranges as fnmatch does. */
function characterClass(body: string): string {
  const negated = body.startsWith("!");
  const inner = negated ? body.slice(1) : body;
  const chunks: string[] = [];
  let start = 0;
  let from = 1;
  for (;;) {
    const dash = inner.indexOf("-", from);
    if (dash < 0) break;
    chunks.push(inner.slice(start, dash));
    start = dash + 1;
    from = dash + 3;
  }
  const last = inner.slice(start);
  if (last !== "" || chunks.length === 0) chunks.push(last);
  else chunks[chunks.length - 1] += "-";
  // A range that runs backwards, such as z-a, matches nothing.
  for (let k = chunks.length - 1; k > 0; k -= 1) {
    const before = chunks[k - 1]!;
    const after = chunks[k]!;
    if (before.slice(-1) > after.slice(0, 1)) {
      chunks[k - 1] = before.slice(0, -1) + after.slice(1);
      chunks.splice(k, 1);
    }
  }
  const members = chunks.map(escapeRegExp).join("-");
  if (members === "") return negated ? "[^]" : "(?!)";
  return `[${negated ? "^" : ""}${members}]`;
}

/** `fnmatch.fnmatchcase` */
export function fnmatchcase(name: string, pattern: string): boolean {
  let source = "";
  let i = 0;
  while (i < pattern.length) {
    const char = pattern[i]!;
    i += 1;
    if (char === "*") source += "[^]*";
    else if (char === "?") source += "[^]";
    else if (char === "[") {
      let end = i;
      if (pattern[end] === "!") end += 1;
      if (pattern[end] === "]") end += 1;
      end = pattern.indexOf("]", end);
      if (end < 0) source += "\\[";
      else {
        source += characterClass(pattern.slice(i, end));
        i = end + 1;
      }
    } else source += escapeRegExp(char);
  }
  return new RegExp(`^(?:${source})$`).test(name);
}
