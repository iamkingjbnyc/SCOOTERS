/**
 * NYC ATV Warehouse - phone assistant order emailer (Cloudflare Worker)
 *
 * Vapi calls this Worker when a call ends ("end-of-call-report"). The Worker emails the order or
 * message to sales@nycatvwarehouse.com using Resend (https://resend.com).
 *
 * Variables / secrets (Worker -> Settings -> Variables and Secrets):
 *   TO_EMAIL        (variable)  default: sales@nycatvwarehouse.com
 *   FROM_EMAIL      (variable)  e.g. "NYC ATV Phone Orders <orders@nycatvwarehouse.com>"
 *                               (the domain must be verified in Resend)
 *   RESEND_API_KEY  (SECRET)    your Resend API key
 *   VAPI_SECRET     (SECRET)    any long random string; the same value goes in Vapi's Server URL "secret"
 */

const esc = (s) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

const LABELS = {
  pickup_order: 'Pickup order',
  delivery_order: 'Delivery order',
  callback_request: 'Callback request',
  general_question: 'General question',
};

function fmtPhone(p) {
  const d = String(p || '').replace(/\D/g, '');
  if (d.length === 11 && d[0] === '1') return `(${d.slice(1, 4)}) ${d.slice(4, 7)}-${d.slice(7)}`;
  if (d.length === 10) return `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}`;
  return p || '';
}

function row(label, value) {
  if (!value) return '';
  return `<tr><td style="padding:6px 12px 6px 0;color:#555;vertical-align:top;white-space:nowrap"><b>${esc(label)}</b></td><td style="padding:6px 0">${esc(value)}</td></tr>`;
}

// Vapi "Structured Outputs" return one text value of "key: value" lines (see the phone_order output).
function parseOrder(outputs) {
  const d = {};
  for (const o of Object.values(outputs || {})) {
    const r = o && o.result;
    if (typeof r !== 'string') continue;
    for (const line of r.split('\n')) {
      const m = line.match(/^\s*(\w+)\s*:\s*(.*)$/);
      if (m) d[m[1]] = m[2].trim();
    }
    break;
  }
  return d;
}

function buildEmail(msg) {
  const call = msg.call || {};
  const analysis = msg.analysis || {};
  const d = analysis.structuredData || parseOrder(msg.artifact?.structuredOutputs);
  const callerNumber = call.customer?.number || msg.customer?.number || '';
  const kind = LABELS[d.callType] || 'Phone call';
  const who = d.customerName || fmtPhone(d.phone || callerNumber) || 'Unknown caller';
  const isOrder = d.callType === 'pickup_order' || d.callType === 'delivery_order';
  const subject = `${isOrder ? 'NEW PHONE ORDER' : 'Phone call'}: ${kind} - ${who}`;

  const started = msg.startedAt || call.startedAt || '';
  const when = started
    ? new Date(started).toLocaleString('en-US', { timeZone: 'America/New_York', dateStyle: 'medium', timeStyle: 'short' }) + ' ET'
    : '';
  const secs = Math.round(msg.durationSeconds || 0);
  const transcript = msg.artifact?.transcript || msg.transcript || '';
  const recording = msg.artifact?.recordingUrl || msg.recordingUrl || '';

  let depositNote = '';
  if (d.callType === 'delivery_order') {
    depositNote = d.deliveryPrice && /free/i.test(d.deliveryPrice)
      ? '$100 deposit due (deducted from total - free delivery zone). Send credit/debit link or collect by Zelle.'
      : '$100 deposit due (this is the delivery fee, not deducted). Send credit/debit link or collect by Zelle.';
  }

  const html = `
<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;color:#111;max-width:640px">
  <h2 style="margin:0 0 4px">${esc(subject)}</h2>
  <div style="color:#666;margin-bottom:14px">${esc(when)}${secs ? ` &middot; ${secs}s call` : ''} &middot; Caller ID ${esc(fmtPhone(callerNumber) || 'unknown')}</div>
  <table style="border-collapse:collapse">
    ${row('Type', kind)}
    ${row('Item(s)', d.items)}
    ${row('Name', d.customerName)}
    ${row('Phone', fmtPhone(d.phone))}
    ${row('Address', d.address)}
    ${row('Fulfillment', d.fulfillment && d.fulfillment !== 'none' ? d.fulfillment.replace(/_/g, ' ') : '')}
    ${row('Preferred time', d.preferredDateTime)}
    ${row('Delivery price', d.deliveryPrice)}
    ${row('Deposit', d.depositMethod ? `${d.depositMethod}${depositNote ? ' - ' + depositNote : ''}` : depositNote)}
    ${row('Notes / follow-up', d.notes)}
  </table>
  ${analysis.summary ? `<h3 style="margin:18px 0 6px">Call summary</h3><p style="margin:0">${esc(analysis.summary)}</p>` : ''}
  ${recording ? `<p><a href="${esc(recording)}">Listen to the recording</a></p>` : ''}
  ${transcript ? `<h3 style="margin:18px 0 6px">Transcript</h3><pre style="white-space:pre-wrap;font-family:inherit;background:#f6f6f6;padding:10px;border-radius:6px">${esc(transcript)}</pre>` : ''}
  <p style="color:#888;font-size:12px;margin-top:18px">Sent automatically by Max, the NYC ATV Warehouse phone assistant. Orders are requests until the team confirms them. Call ID: ${esc(call.id || '')}</p>
</div>`;

  const text = [
    subject,
    when,
    `Caller ID: ${fmtPhone(callerNumber)}`,
    d.items && `Items: ${d.items}`,
    d.customerName && `Name: ${d.customerName}`,
    d.phone && `Phone: ${fmtPhone(d.phone)}`,
    d.address && `Address: ${d.address}`,
    d.fulfillment && `Fulfillment: ${d.fulfillment}`,
    d.preferredDateTime && `Preferred time: ${d.preferredDateTime}`,
    d.deliveryPrice && `Delivery price: ${d.deliveryPrice}`,
    d.depositMethod && `Deposit method: ${d.depositMethod}`,
    d.notes && `Notes: ${d.notes}`,
    analysis.summary && `\nSummary: ${analysis.summary}`,
    recording && `Recording: ${recording}`,
    transcript && `\nTranscript:\n${transcript}`,
  ].filter(Boolean).join('\n');

  return { subject, html, text };
}

export default {
  async fetch(request, env) {
    if (request.method !== 'POST') return new Response('NYC ATV phone order emailer is running.', { status: 200 });

    // Shared-secret check (Vapi sends it in the x-vapi-secret header).
    const given = request.headers.get('x-vapi-secret') || (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
    if (!env.VAPI_SECRET || given !== env.VAPI_SECRET) return new Response('Unauthorized', { status: 401 });

    let body;
    try { body = await request.json(); } catch { return new Response('Bad JSON', { status: 400 }); }
    const msg = body.message || body;

    // Vapi sends several event types to the same URL; only the end-of-call report is emailed.
    if (msg.type !== 'end-of-call-report') return new Response(JSON.stringify({ ok: true, skipped: msg.type || 'unknown' }), { status: 200 });

    // Skip accidental dial-and-hang-up calls with no conversation.
    const secs = msg.durationSeconds || 0;
    const hasText = (msg.artifact?.transcript || msg.transcript || '').length > 20;
    if (secs < 5 && !hasText) return new Response(JSON.stringify({ ok: true, skipped: 'empty call' }), { status: 200 });

    const { subject, html, text } = buildEmail(msg);
    if (!env.RESEND_API_KEY) return new Response('RESEND_API_KEY missing', { status: 500 });

    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: env.FROM_EMAIL || 'NYC ATV Phone Orders <orders@nycatvwarehouse.com>',
        to: [env.TO_EMAIL || 'sales@nycatvwarehouse.com'],
        subject,
        html,
        text,
      }),
    });
    if (!res.ok) return new Response('Email provider error: ' + (await res.text()), { status: 502 });
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  },
};
