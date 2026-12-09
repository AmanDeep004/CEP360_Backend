import axios from "axios";
import EmailLog from "../models/emailLogModel.js";

// Module-level token cache — persists for the lifetime of the process
let _cachedToken = null;
let _tokenExpiresAt = 0;

const TENANT_ID = process.env.MS_GRAPH_TENANT_ID;
const CLIENT_ID = process.env.MS_GRAPH_CLIENT_ID;
const CLIENT_SECRET = process.env.MS_GRAPH_CLIENT_SECRET;
const SENDER_EMAIL =
  process.env.MS_GRAPH_SENDER_EMAIL || "alert@kestoneglobal.biz";
const DISABLE_EMAIL = process.env.DISABLE_EMAIL === "true";

/**
 * Fetch an OAuth2 client-credentials token from Microsoft identity platform.
 * Re-uses cached token until 60 s before expiry.
 */
async function getAccessToken() {
  const now = Date.now();
  if (_cachedToken && now < _tokenExpiresAt - 60_000) {
    return _cachedToken;
  }

  const params = new URLSearchParams({
    client_id: CLIENT_ID,
    client_secret: CLIENT_SECRET,
    scope: "https://graph.microsoft.com/.default",
    grant_type: "client_credentials",
  });

  const response = await axios.post(
    `https://login.microsoftonline.com/${TENANT_ID}/oauth2/v2.0/token`,
    params.toString(),
    { headers: { "Content-Type": "application/x-www-form-urlencoded" } }
  );

  _cachedToken = response.data.access_token;
  // expires_in is in seconds
  _tokenExpiresAt = now + response.data.expires_in * 1000;
  return _cachedToken;
}

/**
 * Wraps plain HTML content in a Kestone branded email shell.
 * Fully responsive: table-based layout + MSO conditionals for Outlook
 * + @media queries for Gmail/Apple Mail/iOS/Android.
 */
function wrapInBrandTemplate(subject, body) {
  return `<!DOCTYPE html>
<html lang="en" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office">
<head>
  <meta charset="UTF-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1.0"/>
  <meta http-equiv="X-UA-Compatible" content="IE=edge"/>
  <meta name="x-apple-disable-message-reformatting"/>
  <title>${subject}</title>
  <!--[if mso]>
  <noscript><xml><o:OfficeDocumentSettings><o:PixelsPerInch>96</o:PixelsPerInch></o:OfficeDocumentSettings></xml></noscript>
  <![endif]-->
  <style>
    /* ── Reset ── */
    body, table, td, p, a, li { -webkit-text-size-adjust: 100%; -ms-text-size-adjust: 100%; }
    table, td { mso-table-lspace: 0pt; mso-table-rspace: 0pt; border-collapse: collapse; }
    img { -ms-interpolation-mode: bicubic; border: 0; display: block; }
    body { margin: 0 !important; padding: 0 !important; background-color: #f4f6f8; width: 100% !important; }

    /* ── Mobile overrides ── */
    @media screen and (max-width: 620px) {
      .email-outer   { width: 100% !important; }
      .header-cell   { padding: 16px 20px !important; }
      .body-cell     { padding: 20px 16px !important; }
      .footer-cell   { padding: 14px 16px !important; }
      /* Summary cards: 3-col → 1-col */
      .card-col      { display: block !important; width: 100% !important; max-width: 100% !important; padding: 4px 0 !important; box-sizing: border-box !important; }
      /* PM stat cells: horizontal → stacked */
      .stat-cell     { display: block !important; width: 100% !important; padding: 3px 0 !important; white-space: normal !important; }
      /* Section headings */
      .email-h1      { font-size: 15px !important; }
    }
  </style>
</head>
<body style="margin:0;padding:0;background-color:#f4f6f8;width:100%;">

  <!-- Outer background table -->
  <table width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#f4f6f8" style="background-color:#f4f6f8;">
    <tr><td align="center" style="padding:24px 12px;">

      <!-- Outlook width lock -->
      <!--[if mso]>
      <table align="center" border="0" cellspacing="0" cellpadding="0" width="600"><tr><td>
      <![endif]-->

      <!-- Email shell -->
      <table class="email-outer" width="600" align="center" cellpadding="0" cellspacing="0" border="0"
        style="max-width:600px;width:100%;background:#ffffff;border-radius:8px;overflow:hidden;box-shadow:0 2px 8px rgba(0,0,0,0.08);">

        <!-- HEADER -->
        <tr>
          <td class="header-cell" bgcolor="#0D9A8F" style="background-color:#0D9A8F;padding:20px 32px;border-radius:8px 8px 0 0;">
            <h1 class="email-h1" style="color:#ffffff;margin:0;font-size:18px;font-weight:600;font-family:Arial,sans-serif;line-height:1.3;">
              CEP360 &mdash; CRM Notification
            </h1>
          </td>
        </tr>

        <!-- BODY -->
        <tr>
          <td class="body-cell" bgcolor="#ffffff" style="background-color:#ffffff;padding:28px 32px;color:#374151;font-family:Arial,sans-serif;font-size:14px;line-height:1.7;">
            ${body}
          </td>
        </tr>

        <!-- FOOTER -->
        <tr>
          <td class="footer-cell" bgcolor="#f4f6f8" style="background-color:#f4f6f8;padding:16px 32px;font-size:12px;color:#9ca3af;text-align:center;border-top:1px solid #e5e7eb;border-radius:0 0 8px 8px;font-family:Arial,sans-serif;">
            This is an automated notification from CEP360 CRM &bull; Kestone Global &bull; Do not reply to this email.
          </td>
        </tr>

      </table>

      <!--[if mso]>
      </td></tr></table>
      <![endif]-->

    </td></tr>
  </table>

</body>
</html>`;
}

/**
 * Send an email via Microsoft Graph API and persist a log entry.
 *
 * @param {string} toEmail   - Recipient email address
 * @param {string} subject   - Email subject
 * @param {string} htmlBody  - HTML content (will be wrapped in brand template)
 * @param {object} meta      - { trigger, campaignId?, recipientUserId? }
 */
export async function sendEmail(toEmail, subject, htmlBody, meta = {}) {
  if (DISABLE_EMAIL) return;
  if (!toEmail || !subject || !htmlBody) {
    console.warn(
      "[GraphMailer] sendEmail called with missing params — skipped"
    );
    return;
  }

  const { trigger, campaignId = null, recipientUserId = null, cc = [], bcc = [] } = meta;

  try {
    const accessToken = await getAccessToken();

    const payload = {
      message: {
        subject,
        from: {
          emailAddress: {
            name: "CEP 360",
            address: SENDER_EMAIL,
          },
        },
        body: {
          contentType: "HTML",
          content: wrapInBrandTemplate(subject, htmlBody),
        },
        toRecipients: [{ emailAddress: { address: toEmail } }],
        ...(cc.length ? { ccRecipients: cc.map(addr => ({ emailAddress: { address: addr } })) } : {}),
        ...(bcc.length ? { bccRecipients: bcc.map(addr => ({ emailAddress: { address: addr } })) } : {}),
      },
    };

    await axios.post(
      `https://graph.microsoft.com/v1.0/users/${SENDER_EMAIL}/sendMail`,
      payload,
      {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
      }
    );

    console.log(
      `[GraphMailer] Email sent → ${toEmail} | Trigger: ${trigger} | Subject: ${subject}`
    );

    // Persist log — fire-and-forget, never block on this
    EmailLog.create({
      to: toEmail,
      subject,
      body: htmlBody,
      trigger,
      campaignId,
      recipientUserId,
      status: "sent",
    }).catch((e) =>
      console.error(`[GraphMailer] EmailLog save failed: ${e.message}`)
    );
  } catch (err) {
    const errorMessage = err?.response?.data?.error?.message || err.message;
    console.error(
      `[GraphMailer] Failed to send email to ${toEmail}: ${errorMessage}`
    );

    // Log the failure too
    EmailLog.create({
      to: toEmail,
      subject,
      body: htmlBody,
      trigger,
      campaignId,
      recipientUserId,
      status: "failed",
      errorMessage,
    }).catch((e) =>
      console.error(`[GraphMailer] EmailLog save failed: ${e.message}`)
    );
  }
}
