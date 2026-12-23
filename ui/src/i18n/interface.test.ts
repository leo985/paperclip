import { describe, expect, it } from "vitest";
import { i18n } from ".";
import { DEFAULT_LOCALE } from "./locales";
import { uiText, uiTextFormat } from "./interface";

describe("interface languages", () => {
  it("keeps Chinese as the product default and resolves explicit language choices", async () => {
    expect(DEFAULT_LOCALE).toBe("zh-CN");
    await i18n.changeLanguage("zh-CN");
    expect(uiText("Trust preset")).toBe("信任预设");
    await i18n.changeLanguage("en");
    expect(uiText("Trust preset")).toBe("Trust preset");
  });
  it("preserves runtime values verbatim and falls back for unregistered labels", async () => {
    await i18n.changeLanguage("zh-CN");
    const value = "<User-content __PCVAR0__>";
    expect(uiTextFormat("No __PCVAR0__ available", [value])).toContain(value);
    expect(uiText("unregistered fixture label")).toBe("unregistered fixture label");
  });

  it("uses the 智研 brand in both interface languages and preserves webhook header names", async () => {
    const brandLabel = "Sign in to Paperclip";
    const webhookHelp = "Sign the timestamp, a period, and the exact JSON body with HMAC-SHA256. Send X-Paperclip-Timestamp and X-Paperclip-Signature: sha256=<signature>.";

    for (const language of ["zh-CN", "en"]) {
      await i18n.changeLanguage(language);
      expect(uiText(brandLabel)).toContain("智研");
      expect(uiText(brandLabel)).not.toContain("Paperclip");
      expect(uiText(webhookHelp)).toContain("X-Paperclip-Timestamp");
      expect(uiText(webhookHelp)).toContain("X-Paperclip-Signature");
    }
  });
});
