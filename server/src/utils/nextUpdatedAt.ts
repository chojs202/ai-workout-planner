// MongoDB Dates have millisecond precision; every conditional write must advance the version.
export function nextUpdatedAt(previous: Date): Date {
  return new Date(Math.max(Date.now(), previous.getTime() + 1));
}
