// Text messages (order ready). Nothing is sent until an SMS provider is set up and SMS_PROVIDER is set:
// until then each text is only written to the sms_log table with status "not_sent", so it can be checked.
//
// SMS_PROVIDER=twilio needs TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN and TWILIO_FROM (a number or an
// alphanumeric sender id such as "Scran"). Texts cost money per message on any provider.

/** The order-ready text. Plain GSM characters only (an emoji doubles what a text costs). */
export const readyText = (name, number) =>
  `Scran: ${name ? `${name}, your` : 'Your'} order ${number} is ready to collect. Enjoy!`;

/** UK 07700 900123 → +447700900123 */
export const toE164 = (phone) => (String(phone).startsWith('0') ? '+44' + String(phone).slice(1) : String(phone));

export function createSms(env = process.env, fetchImpl = globalThis.fetch) {
  if (env.SMS_PROVIDER === 'twilio' && env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN && env.TWILIO_FROM) {
    const sid = env.TWILIO_ACCOUNT_SID;
    const auth = 'Basic ' + Buffer.from(`${sid}:${env.TWILIO_AUTH_TOKEN}`).toString('base64');
    return {
      provider: 'twilio',
      async send(to, body) {
        const res = await fetchImpl(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`, {
          method: 'POST',
          headers: { Authorization: auth, 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ To: toE164(to), From: env.TWILIO_FROM, Body: body }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.message || `Twilio said ${res.status}`);
        return { id: data.sid || null, status: 'sent' };
      },
    };
  }
  return { provider: 'none', async send() { return { id: null, status: 'not_sent' }; } };
}
