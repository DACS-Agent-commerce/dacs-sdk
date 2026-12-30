// The text of a value for a message. A thrown or parsed value may have no usable toString, and naming it must not
// throw in place of the failure it describes.
export function printable(value) {
  try { return String(value); } catch { return 'unprintable value'; }
}
