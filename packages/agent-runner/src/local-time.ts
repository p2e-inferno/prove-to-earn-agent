// The one place a moment is written in the owner's zone, so no model or reader converts time itself.
export function localTimeText(
  at: Date,
  timeZone?: string,
  options?: { year?: boolean },
): string {
  try {
    return new Intl.DateTimeFormat("en-GB", {
      timeZone: timeZone || "UTC",
      day: "numeric",
      month: "short",
      ...(options?.year ? { year: "numeric" as const } : {}),
      hour: "2-digit",
      minute: "2-digit",
      timeZoneName: "short",
    }).format(at);
  } catch {
    return `${at.toISOString().slice(0, 16).replace("T", " ")} UTC`;
  }
}
