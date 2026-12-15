export const extensionGuideId = "platform-extension-guide";
export const extensionGuideImagePrefix = "../assets/organization-extension-center/";

const repositoryGuide = "https://github.com/leo985/paperclip/blob/dsp7/main/doc/plugins/PLATFORM_EXTENSION_GUIDE.zh-CN.md";

/** @param {string} title */
export function extensionGuideHeadingId(title) {
  return `${extensionGuideId}-${title.toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, "").trim().replace(/\s+/g, "-")}`;
}

/**
 * @param {string} markdown
 * @param {string} manualPath
 */
export function extensionGuideBody(markdown, manualPath = "") {
  return markdown.replace(/^# [^\n]+\r?\n+/, "")
    .replace(/(!?)\[([^\]\n]+)\]\(([^\s)]+)\)/g, (match, image, label, target) => {
      if (image) return match;
      if (target.startsWith("#")) return `[${label}](${manualPath}#${extensionGuideHeadingId(target.slice(1))})`;
      if (target.startsWith("./") || target.startsWith("../")) {
        return `[${label}](${new URL(target, repositoryGuide).href})`;
      }
      return match;
    });
}
