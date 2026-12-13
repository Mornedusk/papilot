import { describe, expect, it } from "vite-plus/test";

import { isManagedEndpointHostname, managedEndpointHostname } from "./deploymentConfig.ts";

describe("managed endpoint names", () => {
  it("uses relay- prefix and 12-char hash for prod hostnames", () => {
    expect(managedEndpointHostname("prod", "papilot.app", "374165446130904eabcdef1234567890")).toBe(
      "relay-374165446130.papilot.app",
    );
  });

  it("keeps stage prefix and 16-char hash for non-prod stages", () => {
    expect(
      managedEndpointHostname("dev_julius", "papilot.app", "374165446130904eabcdef1234567890"),
    ).toBe("dev-julius-374165446130904e.papilot.app");
    expect(
      managedEndpointHostname("pr-42", "papilot.app", "374165446130904eabcdef1234567890"),
    ).toBe("pr-42-374165446130904e.papilot.app");
  });

  it("rejects hostnames outside the relay zone", () => {
    expect(isManagedEndpointHostname("internal.example.net", "example.com")).toBe(false);
    expect(isManagedEndpointHostname("example.com.attacker.test", "example.com")).toBe(false);
    expect(isManagedEndpointHostname("dev-julius.example.com.", "example.com")).toBe(false);
  });
});
