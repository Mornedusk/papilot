type Msg = string;

export interface AppBrandingUrls {
  readonly website: string;
  readonly desktopDownload: string;
  /** Mobile app landing/QR URL, or `null` when no mobile app is published. */
  readonly mobileApp: string | null;
  /** iOS App Store URL, or `null` when no iOS app is published. */
  readonly iosAppStore: string | null;
  /** Android Google Play URL, or `null` when no Android app is published. */
  readonly androidPlayStore: string | null;
  /** Privacy policy URL, or `null` when no privacy policy is published. */
  readonly privacyPolicy: string | null;
  /** Legal hub URL (mobile WebView), or `null` when no legal pages are published. */
  readonly legal: string | null;
  /** Terms of service URL, or `null` when unpublished. */
  readonly termsOfService: string | null;
  /** Security policy URL, or `null` when unpublished. */
  readonly securityPolicy: string | null;
  /** Vulnerability reporting URL shown in security docs (e.g. GitHub private advisories). */
  readonly securityReportUrl: string;
  /** Privacy contact URL (or `mailto:` address) shown in account lifecycle emails. */
  readonly privacyContactUrl: string;
  /** Noreply email address used for automated git commits (e.g. stack rebase). */
  readonly noreplyEmail: string;
  /** Production relay base URL. */
  readonly relayUrl: string;
  /** Staging relay base URL. */
  readonly stagingRelayUrl: string;
  /** Public Clerk publishable key for client builds, or `null` when unconfigured. */
  readonly clerkPublishableKey: string | null;
  /** Clerk JWT template name used when minting relay tokens. */
  readonly clerkRelayJwtTemplate: string;
  readonly issueTracker: string;
  readonly repository: string;
  /** GitHub `owner/repo` used for desktop release links and fallback update repository display. */
  readonly desktopReleaseRepository: string;
  /** Remote model-manifest JSON URL refreshed in the background, or `null` to use only the bundled manifest. */
  readonly modelManifest: string | null;
  /** Published npm package name for CLI release lookups, or `null` to disable npm release lookups. */
  readonly npmPackageName: string | null;
  /** Default analytics ingest URL when unset in env. Empty string disables default ingest. */
  readonly analyticsIngest: string;
  /** Default hosted web app URL when `T3CODE_HOSTED_APP_URL` is unset. Empty string disables default T3-hosted endpoint. */
  readonly defaultHostedAppUrl: string;
  /** Origin used for hosted thread links (`<origin>/threads/<env>/<thread>`). */
  readonly threadLinkOrigin: string;
  /** Default nightly hosted web app URL. Empty string disables default T3-hosted endpoint. */
  readonly nightlyHostedAppUrl: string;
  /** Default hosted app hostname for universal links / associated domains. Empty string omits default host. */
  readonly hostedAppHost: string;
  /** Default relying party hostname for passkeys / associated domains. Empty string omits default host. */
  readonly relyingPartyHost: string;
  /** External subscription/billing URL for managed relay upgrades, or `null` when none exists. */
  readonly subscriptionUrl: string | null;
  /** POSIX shell installer URL (`curl -fsSL <installShUrl> | sh`). */
  readonly installShUrl: string;
  /** Windows PowerShell installer URL (`irm <installPs1Url> | iex`). */
  readonly installPs1Url: string;
}

export interface AppBrandingDmgWindow {
  readonly width: number;
  readonly height: number;
  readonly appIconX: number;
  readonly appIconY: number;
  readonly applicationsX: number;
  readonly applicationsY: number;
  readonly iconSize: number;
}

export interface AppBrandingDesktop {
  readonly appId: string;
  readonly devAppId: string;
  readonly productName: string;
  readonly nightlyProductName: string;
  readonly executableName: string;
  readonly artifactNamePrefix: string;
  readonly linuxDesktopEntryName: string;
  readonly linuxDevDesktopEntryName: string;
  readonly linuxStartupWmClass: string;
  readonly linuxMaintainer: string;
  readonly linuxSynopsis: string;
  readonly linuxDescription: string;
  readonly linuxMetainfoRelativePath: string;
  readonly linuxMetainfoId: string;
  readonly gnomeExtensionUuid: string;
  readonly userDataDirName: string;
  readonly devUserDataDirName: string;
  readonly legacyUserDataDirName: string | null;
  readonly legacyDevUserDataDirName: string | null;
  readonly dmgWindow: AppBrandingDmgWindow;
  /** Repo-root-relative DMG background image (1x PNG or SVG) overriding upstream's SVG renderer. */
  readonly dmgBackgroundRelativePath?: string;
  /** Repo-root-relative DMG background image (@2x PNG). */
  readonly dmgBackground2xRelativePath?: string;
  /** Repo-root-relative nightly DMG background image. */
  readonly dmgBackgroundNightlyRelativePath?: string;
}

export interface AppBrandingMobile {
  readonly name: string;
  readonly devName: string;
  readonly previewName: string;
  readonly slug: string;
  readonly iosBundleIdentifier: string;
  readonly iosDevBundleIdentifier: string;
  readonly iosPreviewBundleIdentifier: string;
  readonly androidPackage: string;
  readonly androidDevPackage: string;
  readonly androidPreviewPackage: string;
  readonly scheme: string;
  readonly devScheme: string;
  readonly previewScheme: string;
  readonly appleTeamId: string | null;
  readonly expoOwner: string | null;
  readonly easProjectId: string | null;
  readonly updatesUrl: string | null;
  readonly defaultOtlpTracesUrl: string | null;
}

export interface AppBrandingWebAssets {
  readonly faviconIco: string;
  readonly favicon16Png: string;
  readonly favicon32Png: string;
  readonly appleTouchIconPng: string;
  readonly icon192Png: string;
  readonly icon512Png: string;
}

export interface AppBrandingDesktopAssets {
  readonly macIconPng: string;
  readonly linuxIconPng: string;
  readonly windowsIconIco: string;
  readonly macIconIcns?: string;
  readonly devMacIconPng?: string;
  readonly devLinuxIconPng?: string;
  readonly devWindowsIconIco?: string;
  readonly nightlyMacIconPng?: string;
  readonly nightlyLinuxIconPng?: string;
  readonly nightlyWindowsIconIco?: string;
}

export interface AppBrandingMobileAssets {
  readonly appIcon: string;
  readonly iosIcon: string;
  readonly devAppIcon?: string;
  readonly devIosIcon?: string;
  readonly previewAppIcon?: string;
  readonly previewIosIcon?: string;
  readonly androidAdaptiveForeground: string;
  readonly androidAdaptiveBackgroundColor: string;
  readonly androidAdaptiveBackgroundImage?: string;
  readonly androidMonochromeIcon: string;
  readonly androidNotificationIcon: string;
  readonly androidNotificationColor: string;
  readonly widgetMarkSvg: string;
}

export interface AppBrandingAssets {
  readonly web?: AppBrandingWebAssets;
  readonly desktop?: AppBrandingDesktopAssets;
  readonly mobile?: AppBrandingMobileAssets;
}

export interface AppBrandingAttribution {
  readonly label: string | Msg;
  readonly text: string | Msg;
}

export interface AppBrandingVectorRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly rx?: number;
  readonly fill: string;
  readonly darkFill?: string;
}

export interface AppBrandingVectorMark {
  readonly viewBox: string;
  readonly transform?: string;
  readonly rects: ReadonlyArray<AppBrandingVectorRect>;
  readonly wordmark?: {
    readonly viewBox: string;
    readonly transform?: string;
    readonly path: string;
  };
  readonly appIconUrl?: string;
}

export interface AppBrandingManagedPolicy {
  readonly macosAppSupportDirName: string;
  readonly windowsProgramFilesDirName: string;
  readonly linuxEtcDirName: string;
  readonly macosManagedPreferencesDomain: string;
  readonly windowsRegistrySubkey: string;
}

export interface AppBranding {
  readonly baseName: string;
  readonly shortName: string;
  /** Organization or project name displayed in email footers (no legal suffix unless owned). */
  readonly organizationName: string;
  readonly connectName: string;
  readonly accountName: string;
  /** The paid plan that raises Connect limits, as account pages and upgrade copy name it. */
  readonly planName: string;
  /** User-facing CLI binary name (for example `t3` or `papilot`). */
  readonly cliCommand: string;
  /** Environment variable prefix (for example `T3CODE_` or `PAPILOT_`). */
  readonly envPrefix: string;
  /** Background service identifier stem (for example `t3code` or `papilot`). */
  readonly serviceName: string;
  readonly urlScheme: string;
  readonly devUrlScheme: string;
  readonly defaultHomeDirName: string;
  readonly attribution?: AppBrandingAttribution;
  readonly vectorMark?: AppBrandingVectorMark;
  readonly urls: AppBrandingUrls;
  readonly desktop: AppBrandingDesktop;
  readonly mobile: AppBrandingMobile;
  readonly managedPolicy: AppBrandingManagedPolicy;
  readonly assets?: AppBrandingAssets;
}

export interface AppBrandingPatch {
  readonly baseName?: string;
  readonly shortName?: string;
  readonly organizationName?: string;
  readonly connectName?: string;
  readonly accountName?: string;
  readonly planName?: string;
  readonly cliCommand?: string;
  readonly envPrefix?: string;
  readonly serviceName?: string;
  readonly urlScheme?: string;
  readonly devUrlScheme?: string;
  readonly defaultHomeDirName?: string;
  readonly attribution?: AppBrandingAttribution;
  readonly vectorMark?: AppBrandingVectorMark;
  readonly urls?: Partial<AppBrandingUrls>;
  readonly desktop?: Partial<AppBrandingDesktop>;
  readonly mobile?: Partial<AppBrandingMobile>;
  readonly managedPolicy?: Partial<AppBrandingManagedPolicy>;
  readonly assets?: AppBrandingAssets;
}

export const DEFAULT_APP_BRANDING: AppBranding = {
  baseName: "T3 Code",
  shortName: "T3 Code",
  organizationName: "T3 Tools, Inc.",
  connectName: "T3 Connect",
  accountName: "T3 Account",
  planName: "T3 Chat",
  cliCommand: "t3",
  envPrefix: "T3CODE_",
  serviceName: "t3code",
  urlScheme: "t3code",
  devUrlScheme: "t3code-dev",
  defaultHomeDirName: ".t3",
  urls: {
    website: "https://t3.codes",
    desktopDownload: "https://t3.codes/download",
    mobileApp: "https://t3.codes/mobile",
    iosAppStore: "https://apps.apple.com/us/app/t3-code-remote-claude-more/id6787819824",
    androidPlayStore: "https://play.google.com/store/apps/details?id=com.t3tools.t3code",
    privacyPolicy: "https://t3.codes/privacy-policy",
    legal: "https://t3.codes/legal",
    termsOfService: "https://t3.codes/terms-of-service",
    securityPolicy: "https://t3.codes/security-policy",
    securityReportUrl: "https://t3.codes/security-policy",
    privacyContactUrl: "mailto:privacy@t3.tools",
    noreplyEmail: "noreply@t3.codes",
    relayUrl: "https://relay.t3.codes",
    stagingRelayUrl: "https://relay.t3.codes",
    clerkPublishableKey: null,
    clerkRelayJwtTemplate: "t3-relay",
    issueTracker: "https://github.com/pingdotgg/t3code/issues/new",
    repository: "https://github.com/pingdotgg/t3code",
    desktopReleaseRepository: "pingdotgg/t3code",
    modelManifest:
      "https://raw.githubusercontent.com/pingdotgg/t3code/main/apps/server/src/provider/model-manifest.json",
    npmPackageName: "t3",
    analyticsIngest: "https://ingest.t3.codes",
    defaultHostedAppUrl: "https://app.t3.codes",
    threadLinkOrigin: "https://app.t3.codes",
    nightlyHostedAppUrl: "https://nightly.app.t3.codes",
    hostedAppHost: "app.t3.codes",
    relyingPartyHost: "clerk.t3.codes",
    subscriptionUrl: "https://t3.chat/settings/subscription",
    installShUrl: "https://t3.codes/install.sh",
    installPs1Url: "https://t3.codes/install.ps1",
  },
  desktop: {
    appId: "com.t3tools.t3code",
    devAppId: "com.t3tools.t3code.dev",
    productName: "T3 Code (Beta)",
    nightlyProductName: "T3 Code (Nightly)",
    executableName: "t3code",
    artifactNamePrefix: "T3-Code",
    linuxDesktopEntryName: "com.t3tools.T3Code.desktop",
    linuxDevDesktopEntryName: "com.t3tools.T3Code.Development.desktop",
    linuxStartupWmClass: "com.t3tools.T3Code",
    linuxMaintainer: "T3 Tools <hello@t3.codes>",
    linuxSynopsis: "Desktop GUI for coding agents",
    linuxDescription:
      "T3 Code is an open-source desktop app for coding agents. Work with your existing agent subscriptions, review code changes, and run commands in your projects. Connect from desktop, web, or mobile to continue working remotely.",
    linuxMetainfoRelativePath: "apps/desktop/resources/linux/com.t3tools.t3code.metainfo.xml",
    linuxMetainfoId: "com.t3tools.t3code",
    gnomeExtensionUuid: "snap-shot@t3.codes",
    userDataDirName: "t3code-v2",
    devUserDataDirName: "t3code-dev",
    legacyUserDataDirName: "T3 Code (Alpha)",
    legacyDevUserDataDirName: "T3 Code (Dev)",
    dmgWindow: {
      width: 640,
      height: 432,
      appIconX: 166,
      appIconY: 214,
      applicationsX: 474,
      applicationsY: 214,
      iconSize: 120,
    },
  },
  mobile: {
    name: "T3 Code",
    devName: "T3 Code Dev",
    previewName: "T3 Code Preview",
    slug: "t3-code",
    iosBundleIdentifier: "com.t3tools.t3code",
    iosDevBundleIdentifier: "com.t3tools.t3code.dev",
    iosPreviewBundleIdentifier: "com.t3tools.t3code.preview",
    androidPackage: "com.t3tools.t3code",
    androidDevPackage: "com.t3tools.t3code.dev",
    androidPreviewPackage: "com.t3tools.t3code.preview",
    scheme: "t3code",
    devScheme: "t3code-dev",
    previewScheme: "t3code-preview",
    appleTeamId: "ARK85ZXQ4Z",
    expoOwner: "pingdotgg",
    easProjectId: "d763fcb8-d37c-41ea-a773-b54a0ab4a454",
    updatesUrl: "https://u.expo.dev/d763fcb8-d37c-41ea-a773-b54a0ab4a454",
    defaultOtlpTracesUrl: "https://api.axiom.co/v1/traces",
  },
  managedPolicy: {
    macosAppSupportDirName: "T3Code",
    windowsProgramFilesDirName: "T3Code",
    linuxEtcDirName: "t3code",
    macosManagedPreferencesDomain: "com.t3tools.t3code",
    windowsRegistrySubkey: "SOFTWARE\\Policies\\T3Tools\\T3Code",
  },
};

function mergeBranding(base: AppBranding, patch: AppBrandingPatch): AppBranding {
  const mergedAssets: AppBrandingAssets | undefined =
    base.assets !== undefined || patch.assets !== undefined
      ? {
          ...base.assets,
          ...patch.assets,
        }
      : undefined;

  return {
    baseName: patch.baseName ?? base.baseName,
    shortName: patch.shortName ?? base.shortName,
    organizationName: patch.organizationName ?? base.organizationName,
    connectName: patch.connectName ?? base.connectName,
    accountName: patch.accountName ?? base.accountName,
    planName: patch.planName ?? base.planName,
    cliCommand: patch.cliCommand ?? base.cliCommand,
    envPrefix: patch.envPrefix ?? base.envPrefix,
    serviceName: patch.serviceName ?? base.serviceName,
    urlScheme: patch.urlScheme ?? base.urlScheme,
    devUrlScheme: patch.devUrlScheme ?? base.devUrlScheme,
    defaultHomeDirName: patch.defaultHomeDirName ?? base.defaultHomeDirName,
    ...(patch.attribution !== undefined
      ? { attribution: patch.attribution }
      : base.attribution !== undefined
        ? { attribution: base.attribution }
        : {}),
    ...(patch.vectorMark !== undefined
      ? { vectorMark: patch.vectorMark }
      : base.vectorMark !== undefined
        ? { vectorMark: base.vectorMark }
        : {}),
    urls: {
      ...base.urls,
      ...patch.urls,
    },
    desktop: {
      ...base.desktop,
      ...patch.desktop,
    },
    mobile: {
      ...base.mobile,
      ...patch.mobile,
    },
    managedPolicy: {
      ...base.managedPolicy,
      ...patch.managedPolicy,
    },
    ...(mergedAssets !== undefined ? { assets: mergedAssets } : {}),
  };
}

export type MobileAppVariant = "development" | "preview" | "production";

export function resolveMobileAppVariant(value: unknown): MobileAppVariant {
  switch (value) {
    case "development":
    case "preview":
    case "production":
      return value;
    default:
      return "production";
  }
}

export function resolveMobileAppScheme(
  appVariant: unknown,
  branding: AppBranding = getAppBranding(),
): string {
  switch (resolveMobileAppVariant(appVariant)) {
    case "development":
      return branding.mobile.devScheme;
    case "preview":
      return branding.mobile.previewScheme;
    case "production":
      return branding.mobile.scheme;
  }
}

export function renderGnomeExtensionMetadata(
  rawTemplate: string,
  branding: AppBranding = getAppBranding(),
): string {
  const parsed = JSON.parse(rawTemplate) as Record<string, unknown>;
  const branded = {
    ...parsed,
    uuid: branding.desktop.gnomeExtensionUuid,
    name: `${branding.baseName} SnapShots`,
    description: `Allows ${branding.baseName} to capture the focused window, identify it for optional accessibility text, and animate it into ${branding.baseName}. Disable this extension to revoke access.`,
    url: branding.urls.repository,
  };
  return `${JSON.stringify(branded, null, 2)}\n`;
}

export function resolveGnomeCaptureClientNames(
  branding: AppBranding = getAppBranding(),
): readonly [string, string] {
  const prodAppId = branding.desktop.linuxDesktopEntryName.replace(/\.desktop$/, "");
  const devAppId = branding.desktop.linuxDevDesktopEntryName.replace(/\.desktop$/, "");
  return [`${prodAppId}.SnapShot`, `${devAppId}.SnapShot`];
}

export function renderGnomeCaptureService(
  rawSource: string,
  branding: AppBranding = getAppBranding(),
): string {
  const [prodName, devName] = resolveGnomeCaptureClientNames(branding);
  const clientNamesBlock = [
    "export const CLIENT_NAMES = [",
    `  ${JSON.stringify(prodName)},`,
    `  ${JSON.stringify(devName)},`,
    "];",
  ].join("\n");
  let output = rawSource.replace(
    /export const CLIENT_NAMES = \[[\s\S]*?\];/,
    () => clientNamesBlock,
  );
  output = output.replace(
    /throw new Error\("Only [^"]+ may request a snapshot\."\);/,
    () =>
      `throw new Error(${JSON.stringify(`Only ${branding.baseName} may request a snapshot.`)});`,
  );
  return output;
}

export function renderGnomeCaptureFeedback(
  rawSource: string,
  branding: AppBranding = getAppBranding(),
): string {
  let output = rawSource.replace(
    /throw new Error\("[^"]+'s window is not available for activation\."\);/,
    () =>
      `throw new Error(${JSON.stringify(`${branding.baseName}'s window is not available for activation.`)});`,
  );
  output = output.replace(
    /console\.warn\(`[^`]+ capture effects unavailable: \$\{error\.message\}`\);/,
    () => `console.warn(\`${branding.baseName} capture effects unavailable: \${error.message}\`);`,
  );
  return output;
}

export function resourceMonitorExecutableName(
  platform: string = "linux",
  branding: AppBranding = getAppBranding(),
): string {
  return platform === "win32" || platform === "win"
    ? `${branding.cliCommand}-resource-monitor.exe`
    : `${branding.cliCommand}-resource-monitor`;
}

export function readAloudLockScreenMetadata(branding: AppBranding = getAppBranding()): {
  readonly title: string;
  readonly artist: string;
} {
  return {
    title: branding.baseName,
    artist: "Read aloud",
  };
}

let activePatch: AppBrandingPatch | null = null;
let currentBranding: AppBranding = DEFAULT_APP_BRANDING;
const listeners = new Set<() => void>();

function emitChange(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function registerAppBranding(patch: AppBrandingPatch): () => void {
  activePatch = patch;
  currentBranding = mergeBranding(DEFAULT_APP_BRANDING, patch);
  emitChange();
  return () => {
    if (activePatch === patch) {
      activePatch = null;
      currentBranding = DEFAULT_APP_BRANDING;
      emitChange();
    }
  };
}

export function getAppBranding(): AppBranding {
  return currentBranding;
}

export function isCustomBrandingRegistered(): boolean {
  return activePatch !== null;
}

export function subscribeAppBranding(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function resetAppBrandingForTests(): void {
  activePatch = null;
  currentBranding = DEFAULT_APP_BRANDING;
  emitChange();
}

function hasTextBrandingChanges(branding: AppBranding): boolean {
  return (
    branding.baseName !== DEFAULT_APP_BRANDING.baseName ||
    branding.connectName !== DEFAULT_APP_BRANDING.connectName ||
    branding.accountName !== DEFAULT_APP_BRANDING.accountName ||
    branding.planName !== DEFAULT_APP_BRANDING.planName ||
    branding.cliCommand !== DEFAULT_APP_BRANDING.cliCommand ||
    branding.envPrefix !== DEFAULT_APP_BRANDING.envPrefix ||
    branding.urls.npmPackageName !== DEFAULT_APP_BRANDING.urls.npmPackageName
  );
}

/**
 * Formats a user-facing CLI invocation (for example `triage` or `browser setup`).
 * Never emits `npx <pkg>` when `branding.urls.npmPackageName` is `null`.
 */
export function formatCliInvocation(
  subcommand: string,
  options?: {
    readonly preferNpx?: boolean;
    readonly sudo?: boolean;
    readonly branding?: AppBranding;
  },
): string {
  const branding = options?.branding ?? currentBranding;
  const base =
    options?.preferNpx === true && branding.urls.npmPackageName !== null
      ? `npx ${branding.urls.npmPackageName}`
      : branding.cliCommand;
  return [options?.sudo === true ? "sudo" : "", base, subcommand.trim()].filter(Boolean).join(" ");
}

const NPX_T3_PATTERN = /\bnpx\s+t3(@[A-Za-z0-9._-]+)?\b/g;
const STANDALONE_T3_UPPER_PATTERN = /(?<![A-Za-z0-9_./\\-])T3\b(?![ -](?:Chat|Tools)\b)/g;
const STANDALONE_T3_LOWER_PATTERN =
  /(?<![A-Za-z0-9_./\\-])t3(?![A-Za-z0-9_-]|\.(?:chat|codes)\b| chat\b)/g;

/**
 * Rewrites upstream product names (`T3 Connect`, `T3 Account`, `T3 Code`, `T3 home`, standalone
 * `T3`), CLI command mentions (`t3 ...`, `npx t3 ...`), and env-var prefixes (`T3CODE_*`) in
 * user-facing copy when custom branding is registered. Returns the input unchanged under upstream
 * defaults. Preserves attribution text mentioning T3 Code or T3 Tools, Inc.
 */
export function applyBrandProductNames(
  text: string,
  branding: AppBranding = currentBranding,
): string {
  if (!hasTextBrandingChanges(branding)) {
    return text;
  }
  if (!/t3/i.test(text)) return text;
  if (text.includes("T3 Tools, Inc.") || text.includes("unofficial fork")) {
    return text;
  }

  let output = text;

  if (branding.envPrefix !== DEFAULT_APP_BRANDING.envPrefix) {
    output = output.replaceAll(DEFAULT_APP_BRANDING.envPrefix, branding.envPrefix);
  }

  if (
    branding.cliCommand !== DEFAULT_APP_BRANDING.cliCommand ||
    branding.urls.npmPackageName !== DEFAULT_APP_BRANDING.urls.npmPackageName
  ) {
    output = output.replace(NPX_T3_PATTERN, (_match, tag: string | undefined) =>
      branding.urls.npmPackageName === null
        ? branding.cliCommand
        : `npx ${branding.urls.npmPackageName}${tag ?? ""}`,
    );
  }

  output = output
    .replaceAll("T3 Connect", branding.connectName)
    .replaceAll("T3-Connect", branding.connectName.replaceAll(" ", "-"))
    .replaceAll("T3 Chat", branding.planName)
    .replaceAll("T3 Account", branding.accountName)
    .replaceAll("T3 account", `${branding.baseName} account`)
    .replaceAll("T3 Code", branding.baseName)
    .replaceAll("T3-Code", branding.baseName.replaceAll(" ", "-"));

  if (branding.baseName !== DEFAULT_APP_BRANDING.baseName) {
    output = output.replace(STANDALONE_T3_UPPER_PATTERN, branding.baseName);
  }

  if (branding.cliCommand !== DEFAULT_APP_BRANDING.cliCommand) {
    output = output.replace(STANDALONE_T3_LOWER_PATTERN, branding.cliCommand);
  }

  return output;
}

function rewriteTranslationValue(value: unknown, branding: AppBranding): unknown {
  if (typeof value === "string") {
    return applyBrandProductNames(value, branding);
  }
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const updated = rewriteTranslationValue(item, branding);
      if (updated !== item) changed = true;
      return updated;
    });
    return changed ? next : value;
  }
  if (value !== null && typeof value === "object") {
    let changed = false;
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      const updated = rewriteTranslationValue(entry, branding);
      if (updated !== entry) changed = true;
      result[key] = updated;
    }
    return changed ? result : value;
  }
  return value;
}

export function applyBrandToTranslationCatalog(
  catalog: Readonly<Record<string, unknown>>,
  branding: AppBranding = currentBranding,
): Readonly<Record<string, unknown>> {
  if (!hasTextBrandingChanges(branding)) {
    return catalog;
  }
  return rewriteTranslationValue(catalog, branding) as Readonly<Record<string, unknown>>;
}

/**
 * Returns the subset of a source catalog whose values actually change under `branding`.
 * Used by Vite to ship only the English entries that need runtime brand overrides.
 */
export function filterBrandedTranslationCatalog(
  catalog: Readonly<Record<string, unknown>>,
  branding: AppBranding = currentBranding,
): Readonly<Record<string, unknown>> {
  if (!hasTextBrandingChanges(branding)) {
    return {};
  }
  const filtered: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(catalog)) {
    if (rewriteTranslationValue(value, branding) !== value) {
      filtered[key] = value;
    }
  }
  return filtered;
}
