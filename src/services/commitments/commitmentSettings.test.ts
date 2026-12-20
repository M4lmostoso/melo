import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({
  getSetting: vi.fn(),
  setSetting: vi.fn(),
  enableAll: vi.fn(),
  reset: vi.fn(),
}));
vi.mock("@/services/db/settings", () => ({ getSetting: h.getSetting, setSetting: h.setSetting }));
vi.mock("@/services/db/accounts", () => ({
  enableCommitmentsForAllAccounts: h.enableAll,
  resetCommitmentWatermarks: h.reset,
}));

import { setCommitmentExtractionEnabled } from "./commitmentSettings";

beforeEach(() => vi.clearAllMocks());

describe("setCommitmentExtractionEnabled", () => {
  it("first activation ticks every account", async () => {
    h.getSetting.mockResolvedValue(null);
    await setCommitmentExtractionEnabled(true);
    expect(h.enableAll).toHaveBeenCalled();
    expect(h.reset).not.toHaveBeenCalled();
    expect(h.setSetting).toHaveBeenCalledWith("ai_commitment_extraction", "true");
    expect(h.setSetting).toHaveBeenCalledWith("commitment_extraction_initialized", "true");
  });

  it("re-activation starts the ticked accounts from now, so the off period is not analysed", async () => {
    h.getSetting.mockResolvedValue("true");
    await setCommitmentExtractionEnabled(true);
    expect(h.reset).toHaveBeenCalled();
    expect(h.enableAll).not.toHaveBeenCalled();
  });

  it("turning off only writes the switch", async () => {
    await setCommitmentExtractionEnabled(false);
    expect(h.setSetting).toHaveBeenCalledWith("ai_commitment_extraction", "false");
    expect(h.reset).not.toHaveBeenCalled();
    expect(h.enableAll).not.toHaveBeenCalled();
  });
});
