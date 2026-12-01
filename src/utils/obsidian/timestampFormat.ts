import { format } from "date-fns/format";

export const DEFAULT_TIMESTAMP_FORMAT = "hh:mm:ss a | MM-dd-yyyy";

export function formatVaultTimestamp(timestamp: number | Date, pattern = DEFAULT_TIMESTAMP_FORMAT): string {
  return format(timestamp, pattern);
}
