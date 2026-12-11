import type { Driver } from "../types";

const UPPERCASE_WORDS = new Set([
  "SELECT",
  "FROM",
  "WHERE",
  "JOIN",
  "INNER",
  "LEFT",
  "RIGHT",
  "FULL",
  "CROSS",
  "OUTER",
  "ON",
  "AS",
  "AND",
  "OR",
  "NOT",
  "IN",
  "IS",
  "NULL",
  "TRUE",
  "FALSE",
  "LIKE",
  "ILIKE",
  "BETWEEN",
  "EXISTS",
  "GROUP",
  "BY",
  "ORDER",
  "ASC",
  "DESC",
  "HAVING",
  "LIMIT",
  "OFFSET",
  "UNION",
  "ALL",
  "DISTINCT",
  "INSERT",
  "INTO",
  "VALUES",
  "UPDATE",
  "SET",
  "DELETE",
  "CREATE",
  "TABLE",
  "VIEW",
  "INDEX",
  "IF",
  "ALTER",
  "DROP",
  "ADD",
  "PRIMARY",
  "KEY",
  "FOREIGN",
  "REFERENCES",
  "UNIQUE",
  "DEFAULT",
  "WITH",
  "RECURSIVE",
  "CASE",
  "WHEN",
  "THEN",
  "ELSE",
  "END",
  "RETURNING",
  "COUNT",
  "SUM",
  "AVG",
  "MIN",
  "MAX",
  "COALESCE",
  "CAST",
  "PRAGMA",
  "SHOW",
]);

const NEWLINE_TWO_WORD_CLAUSES = new Set([
  "INNER JOIN",
  "LEFT JOIN",
  "RIGHT JOIN",
  "FULL JOIN",
  "CROSS JOIN",
  "GROUP BY",
  "ORDER BY",
  "UNION ALL",
  "INSERT INTO",
  "DELETE FROM",
]);

const NEWLINE_ONE_WORD_CLAUSES = new Set([
  "SELECT",
  "FROM",
  "WHERE",
  "JOIN",
  "HAVING",
  "LIMIT",
  "OFFSET",
  "UNION",
  "VALUES",
  "UPDATE",
  "SET",
  "RETURNING",
  "WITH",
]);

const INDENTED_CLAUSES = new Set(["AND", "OR", "ON"]);

interface FormatPart {
  kind: "word" | "comment" | "string" | "quoted" | "punct" | "ws";
  text: string;
}

function scanParts(sql: string): FormatPart[] {
  const parts: FormatPart[] = [];
  let i = 0;

  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];

    if ((ch === "-" && next === "-") || ch === "#") {
      const start = i;
      while (i < sql.length && sql[i] !== "\n") i += 1;
      parts.push({ kind: "comment", text: sql.slice(start, i) });
      continue;
    }

    if (ch === "/" && next === "*") {
      const start = i;
      i += 2;
      while (i < sql.length && !(sql[i] === "*" && sql[i + 1] === "/")) i += 1;
      i = Math.min(sql.length, i + 2);
      parts.push({ kind: "comment", text: sql.slice(start, i) });
      continue;
    }

    if (ch === "'") {
      const start = i;
      i += 1;
      while (i < sql.length) {
        if (sql[i] === "\\") {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      parts.push({ kind: "string", text: sql.slice(start, i) });
      continue;
    }

    if (ch === "`" || ch === '"') {
      const quote = ch;
      const start = i;
      i += 1;
      while (i < sql.length) {
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      parts.push({ kind: "quoted", text: sql.slice(start, i) });
      continue;
    }

    if (/\s/.test(ch)) {
      const start = i;
      while (i < sql.length && /\s/.test(sql[i])) i += 1;
      parts.push({ kind: "ws", text: sql.slice(start, i) });
      continue;
    }

    if (/[A-Za-z0-9_$]/.test(ch)) {
      const start = i;
      while (i < sql.length && /[A-Za-z0-9_$]/.test(sql[i])) i += 1;
      parts.push({ kind: "word", text: sql.slice(start, i) });
      continue;
    }

    // Two-char operators
    if (
      (ch === "<" && (next === "=" || next === ">")) ||
      (ch === ">" && next === "=") ||
      (ch === "!" && next === "=") ||
      (ch === "|" && next === "|") ||
      (ch === ":" && next === ":")
    ) {
      parts.push({ kind: "punct", text: ch + next });
      i += 2;
      continue;
    }

    parts.push({ kind: "punct", text: ch });
    i += 1;
  }

  return parts;
}

/**
 * Pretty-print SQL queries: uppercase keywords, break major clauses onto
 * readable lines with indentation, and preserve comments & string literals.
 */
export function formatSql(sql: string, _driver: Driver): string {
  const parts = scanParts(sql).filter((p) => p.kind !== "ws");
  if (parts.length === 0) return sql;

  let out = "";
  let parenDepth = 0;
  let inSelectList = false;
  let prevKind: FormatPart["kind"] | null = null;
  let prevText = "";

  const appendNewline = (indent = 0) => {
    out = out.replace(/[ \t]+$/, "");
    if (out.length > 0 && !out.endsWith("\n")) {
      out += "\n";
    }
    out += "  ".repeat(indent);
  };

  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];

    if (part.kind === "comment") {
      if (out.length > 0 && !out.endsWith("\n") && !out.endsWith(" ")) {
        out += " ";
      }
      out += part.text;
      appendNewline(parenDepth);
      prevKind = "comment";
      prevText = part.text;
      continue;
    }

    if (part.kind === "punct") {
      if (part.text === ";") {
        out = out.replace(/[ \t]+$/, "");
        out += ";";
        inSelectList = false;
        if (i < parts.length - 1) {
          out += "\n\n";
        }
        prevKind = "punct";
        prevText = ";";
        continue;
      }
      if (part.text === "(") {
        if (
          prevKind === "word" &&
          UPPERCASE_WORDS.has(prevText.toUpperCase()) &&
          !out.endsWith(" ") &&
          !out.endsWith("\n")
        ) {
          out += " ";
        }
        out += "(";
        parenDepth += 1;
        prevKind = "punct";
        prevText = "(";
        continue;
      }
      if (part.text === ")") {
        parenDepth = Math.max(0, parenDepth - 1);
        out = out.replace(/[ \t]+$/, "");
        out += ")";
        prevKind = "punct";
        prevText = ")";
        continue;
      }
      if (part.text === ",") {
        out = out.replace(/[ \t]+$/, "");
        out += ",";
        if (inSelectList && parenDepth === 0) {
          appendNewline(1);
        } else {
          out += " ";
        }
        prevKind = "punct";
        prevText = ",";
        continue;
      }
      if (part.text === "." || part.text === "::") {
        out = out.replace(/[ \t]+$/, "");
        out += part.text;
        prevKind = "punct";
        prevText = part.text;
        continue;
      }

      if (out.length > 0 && !out.endsWith(" ") && !out.endsWith("\n") && !out.endsWith("(")) {
        out += " ";
      }
      out += part.text + " ";
      prevKind = "punct";
      prevText = part.text;
      continue;
    }

    if (part.kind === "word") {
      const upper = part.text.toUpperCase();
      const nextPart = parts[i + 1];
      const twoWord =
        nextPart?.kind === "word" ? `${upper} ${nextPart.text.toUpperCase()}` : "";

      if (parenDepth === 0 && twoWord && NEWLINE_TWO_WORD_CLAUSES.has(twoWord)) {
        inSelectList = false;
        if (out.trim().length > 0) appendNewline(0);
        out += twoWord + " ";
        i += 1;
        prevKind = "word";
        prevText = nextPart.text;
        continue;
      }

      if (parenDepth === 0 && NEWLINE_ONE_WORD_CLAUSES.has(upper)) {
        inSelectList = upper === "SELECT";
        if (out.trim().length > 0) appendNewline(0);
        out += upper + (upper === "SELECT" ? "\n  " : " ");
        prevKind = "word";
        prevText = upper;
        continue;
      }

      if (parenDepth === 0 && INDENTED_CLAUSES.has(upper)) {
        appendNewline(1);
        out += upper + " ";
        prevKind = "word";
        prevText = upper;
        continue;
      }

      const rendered = UPPERCASE_WORDS.has(upper) ? upper : part.text;
      if (
        out.length > 0 &&
        !out.endsWith(" ") &&
        !out.endsWith("\n") &&
        !out.endsWith("(") &&
        !out.endsWith(".") &&
        !out.endsWith("::")
      ) {
        out += " ";
      }
      out += rendered;
      prevKind = "word";
      prevText = rendered;
      continue;
    }

    // String or quoted identifier
    if (
      out.length > 0 &&
      !out.endsWith(" ") &&
      !out.endsWith("\n") &&
      !out.endsWith("(") &&
      !out.endsWith(".")
    ) {
      out += " ";
    }
    out += part.text;
    prevKind = part.kind;
    prevText = part.text;
  }

  return out.trim();
}
