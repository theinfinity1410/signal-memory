export function subjectKey(name: string): string {
  return name
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

export function normalizeTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

export function looksClosed(title: string, body: string): boolean {
  const text = `${title} ${body}`.toLowerCase();
  return (
    /\b(no longer (accepting|hiring)|position (has been )?filled|role (has been )?filled|vacancy closed|listing closed|applications? closed|this (job|role|position) is closed)\b/.test(
      text,
    )
  );
}

export function daysBetween(laterIso: string, earlierIso: string): number {
  const later = Date.parse(laterIso);
  const earlier = Date.parse(earlierIso);
  return (later - earlier) / (1000 * 60 * 60 * 24);
}

export function toDateOnly(value: string | Date): string {
  if (value instanceof Date) {
    return value.toISOString().slice(0, 10);
  }
  return value.slice(0, 10);
}
