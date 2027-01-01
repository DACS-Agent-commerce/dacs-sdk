export function prepareSdk(
  producer: "sdk-wire" | "sdk-node" | "sdk-seller" | "sdk-client",
  source?: boolean,
): Promise<() => Promise<() => void>>;
