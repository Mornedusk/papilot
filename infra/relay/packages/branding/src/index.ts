import {
  registerAppBranding,
  type AppBrandingAssets,
  type AppBrandingPatch,
} from "@t3tools/shared/branding";

export const PAPILOT_RELEASES_URL = "https://github.com/PapilotAI/papilot/releases";
export const PAPILOT_REPOSITORY_URL = "https://github.com/PapilotAI/papilot";
export const PAPILOT_ISSUE_URL = "https://github.com/PapilotAI/papilot/issues/new";
export const PAPILOT_SECURITY_REPORT_URL =
  "https://github.com/PapilotAI/papilot/security/advisories/new";
export const PAPILOT_NOREPLY_EMAIL = "noreply@papilot.ai";
export const PAPILOT_RELAY_URL = "https://relay.papilot.ai";
export const PAPILOT_STAGING_RELAY_URL = "https://relay-staging.papilot.ai";
export const PAPILOT_CLERK_PUBLISHABLE_KEY =
  "pk_test_dXNhYmxlLXRvdWNhbi0xMjUyLmNsZXJrLmFjY291bnRzLmRldiQ";
export const PAPILOT_CLERK_RELAY_JWT_TEMPLATE = "papilot-relay";

export const PAPILOT_BRAND_ASSETS = {
  web: {
    faviconIco: "papilot/branding/assets/web/favicon.ico",
    favicon16Png: "papilot/branding/assets/web/favicon-16x16.png",
    favicon32Png: "papilot/branding/assets/web/favicon-32x32.png",
    appleTouchIconPng: "papilot/branding/assets/web/apple-touch-icon.png",
    icon192Png: "papilot/branding/assets/web/icon-192x192.png",
    icon512Png: "papilot/branding/assets/web/icon-512x512.png",
  },
  desktop: {
    macIconPng: "papilot/branding/assets/desktop/macos-1024.png",
    linuxIconPng: "papilot/branding/assets/desktop/universal-1024.png",
    windowsIconIco: "papilot/branding/assets/desktop/windows.ico",
    macIconIcns: "papilot/branding/assets/icon.icns",
  },
  mobile: {
    appIcon: "papilot/branding/assets/mobile/ios-1024.png",
    iosIcon: "papilot/branding/assets/mobile/app-icon.icon",
    androidAdaptiveForeground: "papilot/branding/assets/mobile/android-icon-foreground.png",
    androidAdaptiveBackgroundColor: "#E1EEFD",
    androidAdaptiveBackgroundImage: "papilot/branding/assets/mobile/android-icon-background.png",
    androidMonochromeIcon: "papilot/branding/assets/mobile/android-icon-mark.png",
    androidNotificationIcon: "papilot/branding/assets/mobile/android-notification-icon.png",
    androidNotificationColor: "#223575",
    widgetMarkSvg: "papilot/branding/assets/mobile/widget-mark.svg",
  },
} as const satisfies AppBrandingAssets;

export const PAPILOT_VECTOR_MARK = {
  viewBox: "0 0 64 64",
  transform: "translate(34.4715 29.5285) scale(0.1125) rotate(-45)",
  rects: [
    { x: -174, y: -229, width: 236, height: 68, rx: 34, fill: "#223575", darkFill: "#D8E2F9" },
    { x: -124, y: -127, width: 336, height: 68, rx: 34, fill: "#223575", darkFill: "#D8E2F9" },
    { x: -323, y: -24, width: 634, height: 48, rx: 24, fill: "#FF6A64", darkFill: "#FF6A64" },
    { x: -124, y: 59, width: 336, height: 68, rx: 34, fill: "#4D93F8", darkFill: "#4D93F8" },
    { x: -174, y: 161, width: 236, height: 68, rx: 34, fill: "#4D93F8", darkFill: "#4D93F8" },
  ],
  wordmark: {
    viewBox: "0 6 192 64",
    transform: "translate(0 52) scale(0.062 -0.062)",
    path: "M580 537C580 633 502 692 375 692C318 692 262 689 205 689C144 689 84 690 23 692V662L68 659C113 656 121 643 121 569V120C121 41 116 33 70 30L22 27V-3C71 -1 119 0 168 0C217 0 266 -1 315 -3V27L267 30C221 33 216 41 216 120V642C251 650 280 654 314 654C422 654 480 604 480 509C480 419 419 356 332 356C311 356 296 358 270 366L280 330C304 325 318 324 338 324C475 324 580 417 580 537ZM1027.647 -3V27L988.647 29C964.647 30 960.647 38 960.647 87V270C960.647 416 918.647 469 802.647 469C759.647 469 719.647 458 681.647 435L628.647 403V338L654.647 331L667.647 362C687.647 409 698.647 416 744.647 416C838.647 416 877.647 379 880.647 288L781.647 270C645.647 245 588.647 198 588.647 111C588.647 33 635.647 -12 714.647 -12C732.647 -12 749.647 -9 756.647 -4L880.647 82L875.647 -3C901.647 -1 927.647 0 953.647 0C978.647 0 1002.647 -1 1027.647 -3ZM880.647 124C851.647 83 788.647 45 749.647 45C709.647 45 674.647 82 674.647 125C674.647 162 694.647 197 724.647 216C749.647 231 804.647 245 880.647 256ZM1603.294 271C1603.294 382 1511.294 469 1395.294 469C1358.294 469 1322.294 459 1306.294 444L1224.294 369V465L1215.294 469C1164.294 448 1112.294 434 1059.294 428V400H1096.294C1136.294 400 1140.294 393 1140.294 327V-176C1140.294 -239 1137.294 -246 1103.294 -248L1057.294 -251V-281C1099.294 -279 1140.294 -278 1182.294 -278C1224.294 -278 1265.294 -279 1307.294 -281V-251L1261.294 -248C1227.294 -246 1224.294 -239 1224.294 -176V13C1254.294 -5 1286.294 -12 1331.294 -12C1360.294 -12 1386.294 -6 1402.294 4L1516.294 78C1556.294 104 1603.294 207 1603.294 271ZM1516.294 234C1516.294 122 1449.294 39 1359.294 39C1304.294 39 1263.294 57 1224.294 98V306C1224.294 320 1229.294 331 1242.294 348C1271.294 385 1312.294 404 1362.294 404C1456.294 404 1516.294 338 1516.294 234ZM1913.941 -3V27L1867.941 30C1833.941 32 1830.941 39 1830.941 102V465L1821.941 469C1770.941 448 1718.941 434 1665.941 428V400H1702.941C1742.941 400 1746.941 393 1746.941 327V102C1746.941 39 1743.941 32 1709.941 30L1663.941 27V-3C1705.941 -1 1746.941 0 1788.941 0C1830.941 0 1871.941 -1 1913.941 -3ZM1838.941 637C1838.941 666 1818.941 687 1789.941 687C1758.941 687 1738.941 667 1738.941 637C1738.941 607 1758.941 587 1788.941 587C1818.941 587 1838.941 607 1838.941 637ZM2197.588 -3V27L2151.588 30C2117.588 32 2114.588 39 2114.588 102V718L2105.588 726C2061.588 709 2028.588 701 1949.588 689V661H2005.588C2023.588 661 2030.588 650 2030.588 620V102C2030.588 39 2027.588 32 1993.588 30L1947.588 27V-3C1989.588 -1 2030.588 0 2072.588 0C2114.588 0 2155.588 -1 2197.588 -3ZM2724.235 237C2724.235 372 2626.235 469 2489.235 469C2343.235 469 2242.235 366 2242.235 217C2242.235 76 2331.235 -20 2460.235 -20C2614.235 -20 2724.235 87 2724.235 237ZM2631.235 200C2631.235 85 2580.235 13 2499.235 13C2401.235 13 2335.235 109 2335.235 251C2335.235 371 2383.235 436 2471.235 436C2563.235 436 2631.235 336 2631.235 200ZM3052.882 436 2915.882 430V468C2915.882 510 2918.882 546 2926.882 610L2914.882 621C2890.882 606 2860.882 593 2829.882 583C2832.882 553 2833.882 534 2833.882 504V434L2755.882 399V378L2831.882 382V94C2831.882 20 2864.882 -12 2941.882 -12C2964.882 -12 2988.882 -7 2994.882 0L3042.882 53L3029.882 70C3004.882 56 2989.882 51 2970.882 51C2931.882 51 2915.882 71 2915.882 120V382H3043.882Z",
  },
  appIconUrl: "/apple-touch-icon.png",
} as const;

export const PAPILOT_BRANDING = {
  baseName: "Papilot",
  shortName: "Papilot",
  organizationName: "Papilot",
  connectName: "Papilot Connect",
  accountName: "Papilot Account",
  planName: "Papilot plan",
  cliCommand: "papilot",
  envPrefix: "PAPILOT_",
  serviceName: "papilot",
  urlScheme: "papilot",
  devUrlScheme: "papilot-dev",
  defaultHomeDirName: ".papilot",
  vectorMark: PAPILOT_VECTOR_MARK,
  urls: {
    website: PAPILOT_RELEASES_URL,
    desktopDownload: PAPILOT_RELEASES_URL,
    mobileApp: null,
    iosAppStore: null,
    androidPlayStore: null,
    privacyPolicy: null,
    legal: null,
    termsOfService: null,
    securityPolicy: null,
    securityReportUrl: PAPILOT_SECURITY_REPORT_URL,
    privacyContactUrl: PAPILOT_SECURITY_REPORT_URL,
    noreplyEmail: PAPILOT_NOREPLY_EMAIL,
    relayUrl: PAPILOT_RELAY_URL,
    stagingRelayUrl: PAPILOT_STAGING_RELAY_URL,
    clerkPublishableKey: PAPILOT_CLERK_PUBLISHABLE_KEY,
    clerkRelayJwtTemplate: PAPILOT_CLERK_RELAY_JWT_TEMPLATE,
    issueTracker: PAPILOT_ISSUE_URL,
    repository: PAPILOT_REPOSITORY_URL,
    desktopReleaseRepository: "PapilotAI/papilot",
    modelManifest: null,
    npmPackageName: null,
    analyticsIngest: "",
    defaultHostedAppUrl: "",
    threadLinkOrigin: "https://app.papilot.ai",
    nightlyHostedAppUrl: "",
    hostedAppHost: "",
    relyingPartyHost: "",
    subscriptionUrl: null,
    installShUrl: "https://papilot.ai/install.sh",
    installPs1Url: "https://papilot.ai/install.ps1",
  },
  desktop: {
    appId: "ai.papilot.desktop",
    devAppId: "ai.papilot.desktop.dev",
    productName: "Papilot",
    nightlyProductName: "Papilot (Nightly)",
    executableName: "papilot",
    artifactNamePrefix: "Papilot",
    linuxDesktopEntryName: "ai.papilot.desktop.desktop",
    linuxDevDesktopEntryName: "ai.papilot.desktop.Development.desktop",
    linuxStartupWmClass: "ai.papilot.desktop",
    linuxMaintainer: "Papilot Contributors <https://github.com/PapilotAI/papilot>",
    linuxSynopsis: "AI workspace for LaTeX papers",
    linuxDescription:
      "Papilot is an AI workspace for writing, reviewing, and compiling LaTeX papers with your existing coding agent subscriptions.",
    linuxMetainfoRelativePath: "papilot/branding/assets/desktop/ai.papilot.desktop.metainfo.xml",
    linuxMetainfoId: "ai.papilot.desktop",
    gnomeExtensionUuid: "snap-shot@papilot.ai",
    userDataDirName: "papilot",
    devUserDataDirName: "papilot-dev",
    legacyUserDataDirName: null,
    legacyDevUserDataDirName: null,
    dmgWindow: {
      width: 800,
      height: 500,
      appIconX: 234,
      appIconY: 323,
      applicationsX: 620,
      applicationsY: 277,
      iconSize: 80,
    },
    dmgBackgroundRelativePath: "papilot/branding/assets/dmg/dmg-background.png",
    dmgBackground2xRelativePath: "papilot/branding/assets/dmg/dmg-background@2x.png",
    dmgBackgroundNightlyRelativePath: "papilot/branding/assets/dmg/dmg-background.png",
  },
  mobile: {
    name: "Papilot",
    devName: "Papilot Dev",
    previewName: "Papilot Preview",
    slug: "papilot",
    iosBundleIdentifier: "ai.papilot.app",
    iosDevBundleIdentifier: "ai.papilot.app.dev",
    iosPreviewBundleIdentifier: "ai.papilot.app.preview",
    androidPackage: "ai.papilot.app",
    androidDevPackage: "ai.papilot.app.dev",
    androidPreviewPackage: "ai.papilot.app.preview",
    scheme: "papilot",
    devScheme: "papilot-dev",
    previewScheme: "papilot-preview",
    appleTeamId: null,
    expoOwner: null,
    easProjectId: null,
    updatesUrl: null,
    defaultOtlpTracesUrl: null,
  },
  managedPolicy: {
    macosAppSupportDirName: "Papilot",
    windowsProgramFilesDirName: "Papilot",
    linuxEtcDirName: "papilot",
    macosManagedPreferencesDomain: "ai.papilot.desktop",
    windowsRegistrySubkey: "SOFTWARE\\Policies\\Papilot\\Papilot",
  },
  assets: PAPILOT_BRAND_ASSETS,
} as const satisfies AppBrandingPatch;

export function registerPapilotBranding(): () => void {
  return registerAppBranding(PAPILOT_BRANDING);
}
