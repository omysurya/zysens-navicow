//! Centralized naming rules for database objects.
//! Supports common naming conventions and validates names against them.

export type NamingConvention = "snake_case" | "camelCase" | "PascalCase" | "UPPER_CASE" | "kebab-case";

const CONVENTION_PATTERNS: Record<NamingConvention, RegExp> = {
  snake_case: /^[a-z][a-z0-9_]*$/,
  camelCase: /^[a-z][a-zA-Z0-9]*$/,
  PascalCase: /^[A-Z][a-zA-Z0-9]*$/,
  UPPER_CASE: /^[A-Z][A-Z0-9_]*$/,
  "kebab-case": /^[a-z][a-z0-9-]*$/,
};

export function isValidName(name: string, convention: NamingConvention): boolean {
  return CONVENTION_PATTERNS[convention].test(name);
}

export function suggestName(name: string, convention: NamingConvention): string {
  if (isValidName(name, convention)) return name;

  // Convert to words first
  const words = name
    .split(/[_\-\s]+/)
    .flatMap((part) => part.match(/[A-Z]?[a-z0-9]+|[A-Z]+(?=[A-Z]|$)/g) ?? [part])
    .filter(Boolean)
    .map((w) => w.toLowerCase());

  switch (convention) {
    case "snake_case":
      return words.join("_");
    case "camelCase":
      return words.map((w, i) => (i === 0 ? w : w.charAt(0).toUpperCase() + w.slice(1))).join("");
    case "PascalCase":
      return words.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join("");
    case "UPPER_CASE":
      return words.map((w) => w.toUpperCase()).join("_");
    case "kebab-case":
      return words.join("-");
  }
}

export function getConventionLabel(convention: NamingConvention): string {
  const labels: Record<NamingConvention, string> = {
    snake_case: "snake_case (my_column)",
    camelCase: "camelCase (myColumn)",
    PascalCase: "PascalCase (MyColumn)",
    UPPER_CASE: "UPPER_CASE (MY_COLUMN)",
    "kebab-case": "kebab-case (my-column)",
  };
  return labels[convention];
}

export const DEFAULT_CONVENTION: NamingConvention = "snake_case";

export const NAMING_CONVENTIONS: readonly NamingConvention[] = [
  "snake_case",
  "camelCase",
  "PascalCase",
  "UPPER_CASE",
  "kebab-case",
];

const STORAGE_KEY = "navicow.namingConvention";

export function loadNamingConvention(): NamingConvention {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw && (NAMING_CONVENTIONS as readonly string[]).includes(raw)) {
      return raw as NamingConvention;
    }
  } catch {
    // Ignore storage errors (e.g. restricted webview contexts).
  }
  return DEFAULT_CONVENTION;
}

export function saveNamingConvention(convention: NamingConvention): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, convention);
  } catch {
    // Ignore storage errors.
  }
}
