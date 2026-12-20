import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({
  getSetting: vi.fn(),
  setSetting: vi.fn(),
  isAiAvailable: vi.fn(),
  scan: vi.fn(),
  process: vi.fn(),
  purge: vi.fn(),
  order: [] as string[],
}));
vi.mock("@/services/db/settings", () => ({ getSetting: h.getSetting, setSetting: h.setSetting }));
vi.mock("@/services/ai/providerManager", () => ({ isAiAvailable: h.isAiAvailable }));
vi.mock("./scanner", () => ({ scanNewMessages: h.scan }));
vi.mock("./processor", () => ({ processPendingCommitments: h.process }));
vi.mock("@/services/db/commitmentQueue", () => ({ purgeOldScans: h.purge }));

import { runCommitmentCycle } from "./commitmentChecker";
import { useUIStore } from "@/stores/uiStore";

const NOW = 1_800_000_000_000;

beforeEach(() => {
  vi.clearAllMocks();
  h.order.length = 0;
  h.getSetting.mockImplementation(async (k: string) => (k === "ai_commitment_extraction" ? "true" : null));
  h.isAiAvailable.mockResolvedValue(true);
  h.scan.mockImplementation(async () => { h.order.push("scan"); return { queued: 0, skipped: 0 }; });
  h.process.mockImplementation(async () => { h.order.push("process"); });
});

describe("runCommitmentCycle", () => {
  it("does nothing while the switch is off", async () => {
    h.getSetting.mockResolvedValue("false");
    await runCommitmentCycle(NOW);
    expect(h.scan).not.toHaveBeenCalled();
    expect(h.process).not.toHaveBeenCalled();
  });

  it("does nothing without an AI provider", async () => {
    h.isAiAvailable.mockResolvedValue(false);
    await runCommitmentCycle(NOW);
    expect(h.scan).not.toHaveBeenCalled();
    expect(h.process).not.toHaveBeenCalled();
  });

  it("scans, then processes", async () => {
    await runCommitmentCycle(NOW);
    expect(h.order).toEqual(["scan", "process"]);
  });

  it("purges at most once a day", async () => {
    await runCommitmentCycle(NOW);
    expect(h.purge).toHaveBeenCalledTimes(1);
    expect(h.setSetting).toHaveBeenCalledWith("commitment_scan_last_purge", String(NOW));

    h.purge.mockClear();
    h.getSetting.mockImplementation(async (k: string) =>
      k === "ai_commitment_extraction" ? "true" : k === "commitment_scan_last_purge" ? String(NOW - 3_600_000) : null);
    await runCommitmentCycle(NOW);
    expect(h.purge).not.toHaveBeenCalled();
  });
});

describe("offline", () => {
  it("does not scan or call the AI while offline", async () => {
    useUIStore.setState({ isOnline: false });
    await runCommitmentCycle(NOW);
    expect(h.scan).not.toHaveBeenCalled();
    expect(h.process).not.toHaveBeenCalled();
    useUIStore.setState({ isOnline: true });
  });
});
