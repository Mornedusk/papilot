import "@papilot/branding/register";
import { getAppBranding, type AppBranding } from "@t3tools/shared/branding";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

export const accountEmailSender = (relayApiZoneName: string) => ({
  domain: `mail.${relayApiZoneName}`,
  address: `noreply@mail.${relayApiZoneName}`,
});

export class AccountEmailFailed extends Schema.TaggedError<AccountEmailFailed>()(
  "AccountEmailFailed",
  { cause: Schema.Defect() },
) {}

export interface AccountEmailMessage {
  readonly from: { readonly email: string; readonly name: string };
  readonly to: string;
  readonly replyTo?: string;
  readonly subject: string;
  readonly text: string;
  readonly html: string;
}

const SANS = "-apple-system,BlinkMacSystemFont,'Inter','Segoe UI',Helvetica,Arial,sans-serif";

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function resolvePrivacyContact(branding: AppBranding): {
  readonly replyTo?: string;
  readonly textLine: string;
  readonly htmlLine: string;
} {
  const contactUrl = branding.urls.privacyContactUrl.trim();
  if (contactUrl.toLowerCase().startsWith("mailto:")) {
    const address = contactUrl.slice("mailto:".length).trim();
    return {
      replyTo: address,
      textLine: `Didn't delete your account, or have a question? Reply to this email or write to ${address}.`,
      htmlLine: `Didn't delete your account, or have a question?<br />Reply to this email or write to <a href="mailto:${escapeHtml(address)}" style="color:#6e9bfb;text-decoration:none;">${escapeHtml(address)}</a>.`,
    };
  }
  return {
    textLine: `Didn't delete your account, or have a question? Reach out at ${contactUrl}.`,
    htmlLine: `Didn't delete your account, or have a question?<br />Reach out at <a href="${escapeHtml(contactUrl)}" style="color:#6e9bfb;text-decoration:none;">${escapeHtml(contactUrl)}</a>.`,
  };
}

function resolveBrandIconUrl(websiteUrl: string): string | null {
  try {
    const parsed = new URL(websiteUrl);
    if (parsed.protocol !== "https:" || parsed.hostname === "github.com") {
      return null;
    }
    return `${parsed.origin}/apple-touch-icon.png`;
  } catch {
    return null;
  }
}

function renderDeletionNoticeText(branding: AppBranding): string {
  const contact = resolvePrivacyContact(branding);
  return `Your ${branding.baseName} account has been deleted.

Our systems: we've deleted your ${branding.connectName} account, linked environments and tunnels, and registered phones and notification settings. Usage data and logs linked to your account, and our backups, are deleted within 30 days.

Your devices: uninstalling ${branding.baseName} doesn't remove its data from your computer. To remove your threads, projects and settings, uninstall the app and delete the ${branding.defaultHomeDirName} folder in your home folder. On a phone, deleting the app removes its data.

${contact.textLine}

${branding.organizationName} · ${branding.urls.website}`;
}

// Dark palette and outro-card styling from the launch-video kit (apps/web dark theme).
function renderDeletionNoticeHtml(branding: AppBranding): string {
  const contact = resolvePrivacyContact(branding);
  const iconUrl = resolveBrandIconUrl(branding.urls.website);
  const baseName = escapeHtml(branding.baseName);
  const shortName = escapeHtml(branding.shortName);
  const connectName = escapeHtml(branding.connectName);
  const homeDir = escapeHtml(branding.defaultHomeDirName);
  const orgName = escapeHtml(branding.organizationName);
  const website = escapeHtml(branding.urls.website);
  const headerIconRow = iconUrl
    ? `            <tr>
              <td align="center" style="padding:56px 0 0;">
                <img src="${escapeHtml(iconUrl)}" width="64" height="64" alt="${shortName}" style="display:block;width:64px;height:64px;border:1px solid rgba(255,255,255,0.14);border-radius:14px;color:#f1f3f7;font-weight:700;font-size:20px;" />
              </td>
            </tr>
`
    : "";
  const footerIcon = iconUrl
    ? `<img src="${escapeHtml(iconUrl)}" width="16" height="16" alt="" style="display:inline-block;width:16px;height:16px;border:0;border-radius:4px;vertical-align:-3px;margin-right:8px;" />`
    : "";
  const legalLinks: Array<string> = [];
  if (branding.urls.privacyPolicy) {
    legalLinks.push(
      `<a href="${escapeHtml(branding.urls.privacyPolicy)}" style="color:#8e8e93;text-decoration:none;">Privacy</a>`,
    );
  }
  if (branding.urls.termsOfService) {
    legalLinks.push(
      `<a href="${escapeHtml(branding.urls.termsOfService)}" style="color:#8e8e93;text-decoration:none;">Terms</a>`,
    );
  }
  const legalCellHtml =
    legalLinks.length > 0
      ? legalLinks.join(`<span style="color:#3f3f46;">&nbsp;&nbsp;&middot;&nbsp;&nbsp;</span>`)
      : "";

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="color-scheme" content="dark" />
    <meta name="supported-color-schemes" content="dark" />
    <title>Your ${baseName} account has been deleted</title>
  </head>
  <body style="margin:0;padding:0;background:#000000;font-family:${SANS};color:#f1f3f7;-webkit-font-smoothing:antialiased;">
    <div style="display:none;max-height:0;overflow:hidden;">Your ${connectName} account is deleted. Usage data, logs and backups follow within 30 days.</div>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#000000;">
      <tr>
        <td align="center" style="padding:0 16px;background:#000000;background-image:radial-gradient(520px 320px at 50% 0%, rgba(52,107,241,0.22), rgba(0,0,0,0) 70%);">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;">
${headerIconRow}            <tr>
              <td align="center" style="padding:32px 0 0;">
                <h1 style="margin:0;font-size:34px;line-height:1.08;font-weight:760;letter-spacing:-0.04em;color:#f1f3f7;">Your account<br /><span style="color:#a3a3a3;">has been deleted</span></h1>
                <p style="margin:18px 0 0;font-size:16px;line-height:1.55;color:#a3a3a3;">Here's what happens next.</p>
              </td>
            </tr>
            <tr>
              <td style="padding:40px 0 0;">
                <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#0e0e0f;border:1px solid #1d1d20;border-radius:16px;">
                  <tr>
                    <td style="padding:22px 24px;border-bottom:1px solid #1d1d20;">
                      <p style="margin:0 0 6px;font-size:13px;font-weight:600;color:#6e9bfb;">Our systems</p>
                      <p style="margin:0;font-size:15px;line-height:1.6;color:#f1f3f7;">We've deleted your ${connectName} account, linked environments and tunnels, and registered phones and notification settings.</p>
                      <p style="margin:10px 0 0;font-size:15px;line-height:1.6;color:#a3a3a3;">Usage data and logs linked to your account, and our backups, are deleted within <span style="white-space:nowrap;font-weight:650;color:#f1f3f7;">30 days</span>.</p>
                    </td>
                  </tr>
                  <tr>
                    <td style="padding:22px 24px;">
                      <p style="margin:0 0 6px;font-size:13px;font-weight:600;color:#6e9bfb;">Your devices</p>
                      <p style="margin:0;font-size:15px;line-height:1.6;color:#f1f3f7;">Uninstalling ${baseName} doesn't remove its data from your computer. To remove your threads, projects and settings, uninstall the app <strong style="font-weight:650;">and</strong> delete the <span style="white-space:nowrap;font-weight:650;">${homeDir}</span> folder in your home folder.</p>
                      <p style="margin:10px 0 0;font-size:15px;line-height:1.6;color:#a3a3a3;">On a phone, deleting the app removes its data.</p>
                    </td>
                  </tr>
                </table>
              </td>
            </tr>
            <tr>
              <td align="center" style="padding:32px 8px 0;">
                <p style="margin:0;font-size:14px;line-height:1.6;color:#a3a3a3;">${contact.htmlLine}</p>
              </td>
            </tr>
            <tr>
              <td style="padding:48px 0 48px;">
                <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid #1d1d20;">
                  <tr>
                    <td style="padding:20px 0 0;font-size:13px;line-height:1.6;color:#8e8e93;">
                      <a href="${website}" style="color:#8e8e93;text-decoration:none;">${footerIcon}${orgName}</a>
                    </td>
                    <td align="right" style="padding:20px 0 0;font-size:13px;line-height:1.6;white-space:nowrap;">
                      ${legalCellHtml}
                    </td>
                  </tr>
                  <tr>
                    <td colspan="2" style="padding:6px 0 0;font-size:12px;line-height:1.6;color:#636368;">Sent because a ${baseName} account using this address was deleted.</td>
                  </tr>
                </table>
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`;
}

export const deletionNotice = (input: {
  readonly from: string;
  readonly to: string;
  readonly branding?: AppBranding;
}): AccountEmailMessage => {
  const branding = input.branding ?? getAppBranding();
  const contact = resolvePrivacyContact(branding);
  return {
    from: { email: input.from, name: branding.baseName },
    to: input.to,
    ...(contact.replyTo ? { replyTo: contact.replyTo } : {}),
    subject: `Your ${branding.baseName} account has been deleted`,
    text: renderDeletionNoticeText(branding),
    html: renderDeletionNoticeHtml(branding),
  };
};

export class AccountEmails extends Context.Service<
  AccountEmails,
  {
    readonly sendDeletionNotice: (input: {
      readonly to: string;
    }) => Effect.Effect<void, AccountEmailFailed>;
  }
>()("papilot-relay/accounts/AccountEmails") {}

export const layer = (options: {
  readonly from: string;
  readonly send: (message: AccountEmailMessage) => Effect.Effect<unknown, Error>;
}) =>
  Layer.succeed(AccountEmails, {
    sendDeletionNotice: Effect.fn("relay.account_emails.send_deletion_notice")(function* ({ to }) {
      yield* options
        .send(deletionNotice({ from: options.from, to }))
        .pipe(Effect.mapError((cause) => new AccountEmailFailed({ cause })));
    }),
  });
