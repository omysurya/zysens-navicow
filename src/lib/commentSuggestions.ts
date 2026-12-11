//! Comment suggestion engine for "Fill with Comment" feature.
//! Maps common column name patterns to human-readable descriptions.

const COMMENT_PATTERNS: Array<[RegExp, string]> = [
  [/^(id|pk|uuid)$/i, "Primary key identifier"],
  [/^(created_at|createdon|date_created)$/i, "Timestamp when the record was created"],
  [/^(updated_at|updatedon|date_modified|last_updated)$/i, "Timestamp when the record was last updated"],
  [/^(deleted_at|deletedon)$/i, "Timestamp when the record was soft-deleted"],
  [/^(email|email_address)$/i, "Email address"],
  [/^(phone|mobile|telephone|tel)$/i, "Phone number"],
  [/^(name|full_name|first_name|last_name|title)$/i, "Person's name"],
  [/^(address|street|city|state|zip|postal_code|country)$/i, "Address information"],
  [/^(amount|price|cost|total|balance|fee|salary)$/i, "Monetary amount"],
  [/^(status|state|condition)$/i, "Record status"],
  [/^(active|enabled|is_active|is_enabled)$/i, "Whether the record is active"],
  [/^(version|revision)$/i, "Record version number"],
  [/^(notes|description|memo|comment|remarks)$/i, "Free-text notes or description"],
  [/^(code|reference|ref|slug)$/i, "Reference code or slug"],
  [/^(url|website|link|uri)$/i, "Web address"],
  [/^(ip|ip_address)$/i, "IP address"],
  [/^(latitude|lat)$/i, "Latitude coordinate"],
  [/^(longitude|lon|lng)$/i, "Longitude coordinate"],
  [/^(count|quantity|qty|number)$/i, "Count or quantity"],
  [/^(rate|percent|percentage|ratio)$/i, "Rate or percentage value"],
  [/^(password|secret|token|api_key)$/i, "Sensitive credential (masked)"],
];

export function suggestComment(columnName: string, rawType: string): string {
  const name = columnName.toLowerCase();
  for (const [pattern, comment] of COMMENT_PATTERNS) {
    if (pattern.test(name)) {
      return comment;
    }
  }
  // Fallback based on type
  const typeLower = rawType.toLowerCase();
  if (typeLower.includes("int")) return "Numeric identifier or count";
  if (typeLower.includes("text") || typeLower.includes("varchar") || typeLower.includes("char")) return "Text value";
  if (typeLower.includes("real") || typeLower.includes("double") || typeLower.includes("decimal") || typeLower.includes("numeric")) return "Numeric value";
  if (typeLower.includes("date") || typeLower.includes("time") || typeLower.includes("timestamp")) return "Date/time value";
  if (typeLower.includes("bool")) return "Boolean flag";
  return "Column value";
}

export function suggestComments(
  columns: Array<{ name: string; raw_type: string }>,
): Array<{ name: string; suggested: string }> {
  return columns.map((column) => ({
    name: column.name,
    suggested: suggestComment(column.name, column.raw_type),
  }));
}
