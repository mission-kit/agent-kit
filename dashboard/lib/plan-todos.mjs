/**
 * The one reader of plan to-dos. The CLI (plan-index, run-plan, handoff) and Mission Control
 * use it, so a plan that one of them can read never looks empty in the other.
 *
 * It reads the `todos:` list of the frontmatter as people and agents write it: keys in any
 * order after `- id:`, any quote style, extra keys, block text (`content: >-`), CRLF.
 * No YAML dependency: values are single-line scalars or block text.
 */

const ROW_RE = /^(\s*)-\s+id:\s*(.*)$/;
const KEY_RE = /^(\s+)([A-Za-z_][\w-]*):(?:\s+(.*))?$/;
const BLOCK_TEXT_RE = /^[|>][+-]?\d?\s*(?:#.*)?$/;

/** The text between the `---` fences with LF line ends, or null. */
export function planFrontmatter(raw) {
  const match = /^---\n([\s\S]*?)\n---/.exec(String(raw ?? "").replace(/\r\n/g, "\n"));
  return match ? match[1] : null;
}

/** A YAML scalar without its quotes. */
export function unquoteScalar(raw) {
  const v = String(raw ?? "").trim();
  if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) {
    try {
      return JSON.parse(v);
    } catch {
      return v.slice(1, -1);
    }
  }
  if (v.length >= 2 && v.startsWith("'") && v.endsWith("'")) {
    return v.slice(1, -1).replace(/''/g, "'");
  }
  return v;
}

/** First word of a value, without quotes or a trailing comment. */
const word = (value) => unquoteScalar(/^(?:"[^"]*"|'[^']*'|\S+)/.exec(value ?? "")?.[0] ?? "");

/**
 * Every row of the `todos:` list, in file order. `fields` holds the raw value of each key
 * (quotes kept); block text is joined to one line. A row without `status:` has status null.
 * @param {string|null} frontmatter
 * @returns {{ id: string, status: string|null, fields: Record<string, string> }[]}
 */
export function planTodoRows(frontmatter) {
  const lines = String(frontmatter ?? "").split("\n");
  const start = lines.findIndex((line) => /^todos:/.test(line)); // -1: a fragment, read it all
  const rows = [];
  let row = null;
  let keyIndent = -1;
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (start >= 0 && /^[^\s#-]/.test(line)) break; // the next top-level key
    const item = ROW_RE.exec(line);
    if (item) {
      row = { id: word(item[2]), status: null, fields: {} };
      keyIndent = -1;
      if (row.id) rows.push(row);
      continue;
    }
    const key = KEY_RE.exec(line);
    if (!row || !key) continue;
    const indent = key[1].length;
    if (keyIndent < 0) keyIndent = indent;
    if (indent > keyIndent) continue; // nested under another key
    let value = (key[3] ?? "").trim();
    if (BLOCK_TEXT_RE.test(value)) {
      const text = [];
      while (
        i + 1 < lines.length &&
        (lines[i + 1].trim() === "" || /^\s*/.exec(lines[i + 1])[0].length > indent)
      ) {
        i += 1;
        text.push(lines[i].trim());
      }
      value = text.filter(Boolean).join(" ");
    }
    if (!(key[2] in row.fields)) row.fields[key[2]] = value;
    if (key[2] === "status" && row.status === null) row.status = word(value) || null;
  }
  return rows;
}
