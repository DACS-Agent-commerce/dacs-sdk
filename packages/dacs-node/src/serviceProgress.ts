import { canonicalize } from "@kynesyslabs/dacs/canonical";

// Keep the status hint and event deduplication on the same bounded history.
export function serviceProgress(limit: number) {
  const recent = new Map<string, { value: string; differs: boolean }>();
  return {
    changed(key: string, details: { track: string; reasonCode?: string }): boolean {
      const value = canonicalize(details);
      if (recent.get(key)?.value === value) return false;
      recent.delete(key);
      recent.set(key, {
        value,
        differs: details.track === "delivery" && details.reasonCode === "delivery-reads-differ",
      });
      if (recent.size > limit) {
        const oldest = recent.keys().next().value;
        if (oldest !== undefined) recent.delete(oldest);
      }
      return true;
    },
    deliveryStatus() {
      for (const entry of recent.values()) {
        if (entry.differs) return { reasonCode: "delivery-reads-differ" as const };
      }
      return {};
    },
  };
}
