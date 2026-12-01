export function wallTime(value: string): number {
  if (!/^(?:19|20)\d{2}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/u.test(value)) return NaN;
  const canonical = value.length === 16 ? value + ":00" : value;
  const time = new Date(canonical + "Z");
  return Number.isFinite(time.getTime()) && time.toISOString().slice(0, 19) === canonical ? time.getTime() : NaN;
}

export const isScheduledDateTime = (value: string) => Number.isFinite(wallTime(value));

export const isScheduledEstimate = (value: string) =>
  /^[1-9]\d*$/u.test(value) && Number.isSafeInteger(Number(value)) && Number(value) <= 31_536_000;

export const schedulingDateTimeFields = ["datetimeStart", "datetimeEnd"] as const;
export const scheduleValueFields = [...schedulingDateTimeFields, "estimate"] as const;
export type ScheduleValueField = typeof scheduleValueFields[number];

export function unsupportedStoredScheduleValue(key: string, value: unknown): key is ScheduleValueField {
  if (value === undefined || value === null || value === "") return false;
  if (key === "estimate") return (typeof value !== "string" && typeof value !== "number") || !isScheduledEstimate(String(value));
  return schedulingDateTimeFields.some(field => field === key) &&
    (typeof value !== "string" || !isScheduledDateTime(value));
}
