import { Resend } from "resend";

type SendEmailData = {
  to: string;
  subject: string;
  message: string;
  html?: string;
  idempotencyKey?: string;
};

type EmailPayload = {
  from: string;
  to: string;
  subject: string;
  text: string;
  html?: string;
};

const resendApiKey = process.env.RESEND_API_KEY;
const emailFrom = process.env.EMAIL_FROM;
const emailTestTo = process.env.EMAIL_TEST_TO;
const isProduction = process.env.NODE_ENV === "production";

const resend = resendApiKey ? new Resend(resendApiKey) : null;

export async function sendEmailService(data: SendEmailData) {
  if (!resend) {
    throw new Error("RESEND_API_KEY não configurada");
  }

  const recipient = data.to?.trim();

  if (!recipient) {
    throw new Error("Destinatário do e-mail não informado");
  }

  if (!emailFrom) {
    throw new Error("EMAIL_FROM não configurado");
  }

  const useTestRecipient =
    !isProduction &&
    Boolean(emailTestTo?.trim());

  const finalTo = useTestRecipient
    ? emailTestTo!.trim()
    : recipient;

  const testTextPrefix = useTestRecipient
    ? `[TESTE - destinatário real: ${recipient}]\n\n`
    : "";

  const testHtmlPrefix = useTestRecipient
    ? `
      <div
        style="
          background:#fff7ed;
          border:1px solid #fed7aa;
          color:#9a3412;
          padding:12px 16px;
          border-radius:10px;
          margin-bottom:18px;
          font-family:Arial,sans-serif;
          font-size:14px;
        "
      >
        <strong>Modo teste:</strong>
        destinatário real seria
        <strong>${recipient}</strong>.
      </div>
    `
    : "";

  const emailPayload: EmailPayload = {
    from: emailFrom,
    to: finalTo,
    subject: data.subject,
    text: `${testTextPrefix}${data.message}`,
  };

  if (data.html) {
    emailPayload.html =
      `${testHtmlPrefix}${data.html}`;
  }

  const result = data.idempotencyKey
    ? await resend.emails.send(emailPayload, {
        idempotencyKey: data.idempotencyKey,
      })
    : await resend.emails.send(emailPayload);

  if (result.error) {
    throw new Error(
      `Erro ao enviar e-mail: ${result.error.message}`,
    );
  }

  if (!result.data) {
    throw new Error(
      "O provedor de e-mail não retornou confirmação de envio",
    );
  }

  return result.data;
}