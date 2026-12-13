import { afterEach, describe, expect, it } from "@effect/vitest";
import { PAPILOT_BRANDING } from "@papilot/branding";
import { registerAppBranding, resetAppBrandingForTests } from "@t3tools/shared/branding";

import { deletionNotice } from "./AccountEmails.ts";

describe("AccountEmails.deletionNotice", () => {
  afterEach(() => {
    resetAppBrandingForTests();
    registerAppBranding(PAPILOT_BRANDING);
  });

  it("renders Papilot home dir, org footer, and GitHub contact without replyTo or upstream strings", () => {
    registerAppBranding(PAPILOT_BRANDING);
    const notice = deletionNotice({
      from: "noreply@mail.papilot.ai",
      to: "user@example.com",
    });

    expect(notice.from).toEqual({ email: "noreply@mail.papilot.ai", name: "Papilot" });
    expect(notice.replyTo).toBeUndefined();
    expect(notice.subject).toBe("Your Papilot account has been deleted");

    for (const body of [notice.text, notice.html]) {
      expect(body).toContain(".papilot");
      expect(body).toContain("Papilot Connect");
      expect(body).toContain("https://github.com/PapilotAI/papilot/security/advisories/new");
      expect(body).toContain("Papilot");
      expect(body).not.toContain(".t3");
      expect(body).not.toContain("T3 Code");
      expect(body).not.toContain("T3 Connect");
      expect(body).not.toContain("T3 Tools");
      expect(body).not.toContain("t3.codes");
      expect(body).not.toContain("t3.tools");
      expect(body).not.toContain("Inc.");
    }
  });

  it("derives the data directory, product names, and contact link from an arbitrary fake brand", () => {
    const restore = registerAppBranding({
      baseName: "Quasar",
      shortName: "Quasar",
      organizationName: "Quasar Collective",
      connectName: "Quasar Relay",
      defaultHomeDirName: ".quasar-home",
      urls: {
        website: "https://quasar.example",
        privacyPolicy: null,
        termsOfService: null,
        privacyContactUrl: "https://quasar.example/security/new",
      },
    });
    try {
      const notice = deletionNotice({
        from: "noreply@mail.quasar.example",
        to: "alice@example.com",
      });

      expect(notice.from).toEqual({ email: "noreply@mail.quasar.example", name: "Quasar" });
      expect(notice.replyTo).toBeUndefined();
      expect(notice.subject).toBe("Your Quasar account has been deleted");

      for (const body of [notice.text, notice.html]) {
        expect(body).toContain(".quasar-home");
        expect(body).toContain("Quasar Relay");
        expect(body).toContain("Quasar Collective");
        expect(body).toContain("https://quasar.example/security/new");
        expect(body).not.toContain(".t3");
        expect(body).not.toContain(".papilot");
        expect(body).not.toContain("T3 Code");
        expect(body).not.toContain("Papilot");
      }
    } finally {
      restore();
    }
  });
});
