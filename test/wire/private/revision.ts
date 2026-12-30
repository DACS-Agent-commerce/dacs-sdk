import { vi } from "vitest";
import { phaseOneWire } from "../../../src/wire/revision.js";

// As in moduleVersions, select the private revision before loading any SDK entry point.
vi.mock("../../../src/wire/revision.js", () => ({ phaseOneWire: true }));
if (!phaseOneWire) throw new Error("private wire cases require the Phase 1 revision");
