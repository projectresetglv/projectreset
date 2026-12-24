// Project Reset emails, sent through Resend (https://resend.com).
// Secrets (Cloudflare: Worker > Settings > Variables and Secrets):
//   RESEND_API_KEY  the Resend API key
//   EMAIL_FROM      who emails come from, e.g. "Project Reset <hello@yourdomain.com>" (domain verified in Resend)
//   STRIPE_PAYMENT_LINK  the Project Reset Payment Link ids (plink_...), separated by commas: only their checkouts send emails
//   NOTIFY_EMAIL    optional: where Ellis's alerts go. If it's not set, they go to every coach account's email.
// If RESEND_API_KEY or EMAIL_FROM isn't set, emails are skipped quietly and everything else still works.

const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const first = name => esc(String(name || "").trim().split(/\s+/)[0] || "there");

export const BILLING_URL = "https://billing.stripe.com/p/login/14keXXarc4nV49i6oo";

// One branded layout for every email: logo, a heading, the body, an optional button, a sign-off
function layout(origin, { heading, body, button, foot, sign }) {
  const btn = button ? `<tr><td style="padding:8px 0 4px"><a href="${esc(button.href)}" style="display:inline-block;background:#a9e80c;color:#000;font-weight:800;font-size:16px;text-decoration:none;padding:15px 28px;border-radius:999px">${esc(button.label)}</a></td></tr>` : "";
  return `<!doctype html><html><body style="margin:0;background:#f3f7ec;font-family:Montserrat,Helvetica,Arial,sans-serif;color:#000">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3f7ec;padding:28px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#fff;border-radius:22px;padding:32px 30px">
<tr><td><img src="${esc(origin)}/home/email-logo.png" width="120" alt="Project Reset" style="display:block;margin-bottom:22px"></td></tr>
<tr><td style="font-size:30px;line-height:1.05;font-weight:900;font-style:italic;text-transform:uppercase;padding-bottom:16px">${heading}</td></tr>
<tr><td style="font-size:16px;line-height:1.6;color:#2b2f29">${body}</td></tr>
${btn}
<tr><td style="font-size:16px;line-height:1.6;padding-top:20px">${sign || "Change what's below the surface.<br><b>Ellis</b>"}</td></tr>
</table>
${foot ? `<table role="presentation" width="100%" style="max-width:560px"><tr><td style="font-size:12px;line-height:1.5;color:#6b7266;padding:16px 8px;text-align:center">${foot}</td></tr></table>` : ""}
</td></tr></table></body></html>`;
}
const text = html => html.replace(/<br\s*\/?>/g, "\n").replace(/<\/(p|tr|li)>/g, "\n").replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/\n{3,}/g, "\n\n").trim();

// ---------- the emails ----------
// Sent the moment someone pays. Their app access is emailed to them in January, so this email has no link.
// (Their invite is still made & saved when they pay.)
// What they agreed to, in writing, with the cancellation form UK rules say every online buyer must be given
const bought = (origin, when = "before you bought") => {
  const p = 'style="margin:0 0 10px;font-size:14px;line-height:1.55"', mail = `<a href="mailto:support@projectresetglv.co.uk" style="color:#4f7300">support@projectresetglv.co.uk</a>`;
  return `<div style="border-top:1px solid #dfe6d8;margin-top:20px;padding-top:16px">
<p ${p}><b>What you agreed to</b></p>
<p ${p}>You agreed to the <a href="${esc(origin)}/terms" style="color:#4f7300">rules &amp; terms</a> ${when}. Project Reset is run by Ellis Vine, trading as GrowLikeVines, 186 Petts Wood Road, Petts Wood, Orpington, BR5 1LG.</p>
<p ${p}>You asked for the programme to start 24 hours after the sign-up assessment is completed, even if that's within your 14 days. You can cancel within 14 days of buying for a full refund, until your numbers appear in the app. Once they appear, you lose your right to cancel &amp; can't get a refund, unless you qualify for the 5 day guarantee. Your other legal rights aren't affected.</p>
<p ${p}><b>To cancel,</b> email ${mail}. Any clear message is enough, or copy this form:</p>
<p ${p}>To: GrowLikeVines, 186 Petts Wood Road, Petts Wood, Orpington, BR5 1LG, ${mail}<br>I want to cancel my contract for Project Reset.<br>Bought on:<br>Name:<br>Address:<br>Signature (only if you post this form):<br>Date:</p></div>`;
};
// Ellis's email to people who reserved before the start date moved & the new terms were published (sent from the coach area).
// gift: { to } when they reserved it for someone else, so the wording is about that person
export function datesMovedEmail(origin, { name, gift, link, pay, onboard, day1, by }) {
  const who = gift ? (gift.to ? first(gift.to) : "the person it's for") : "", p = x => `<p style="margin:0 0 14px">${x}</p>`, h = x => `<p style="margin:22px 0 10px;font-size:18px"><b>${x}</b></p>`;
  const dates = p(`<b>${gift ? "The new dates" : "Your new dates"}:</b><br>${gift ? "Your payment" : "Payment"} is collected: <b>${esc(pay)}</b><br>Sign-up assessments open: <b>${esc(onboard)}</b><br>Day 1: <b>${esc(day1)}</b>`);
  const terms = h("What you need to do") + p("Please read the full Project Reset rules and terms, then tick each box to agree to them. This is your own private link:")
    + `<p style="margin:0 0 18px"><a href="${esc(link)}" style="display:inline-block;background:#a9e80c;color:#000;font-weight:800;text-decoration:none;padding:15px 28px;border-radius:999px">Read &amp; agree</a><br><span style="font-size:13px;word-break:break-all">${esc(link)}</span></p>`
    + p(`Please do this by <b>${esc(by)}</b>, before your payment is collected. Read the refund terms carefully, as they have changed since you reserved: once ${gift ? (gift.to ? who + "'s" : "their") : "your"} numbers appear in the app, there are no refunds unless ${gift ? "they" : "you"} qualify for the 5 day guarantee.`)
    + (gift ? p(`Please also check that the rules and the <a href="${esc(origin)}/food-list" style="color:#4f7300">approved food list</a> would suit ${gift.to ? who : "them"}. They'll need to agree to them themselves when they sign up.`) : "")
    + p(`If the new dates or the terms don't work for you, email <a href="mailto:support@projectresetglv.co.uk" style="color:#4f7300">support@projectresetglv.co.uk</a> before your payment is collected. We'll cancel your reservation and you won't be charged.`)
    + p("Thank you again for your patience, understanding and most importantly, your trust.");
  const body = gift ? [
    `Dear ${first(name)}`,
    `After a great deal of thought, I've made the decision to move the opening date of Project Reset. This affects the gift you reserved${gift.to ? " for " + who : ""}.`,
    "Firstly, I want to personally apologise. I'm very aware that the original start date may already have been firmly in your plans.",
    "Over recent weeks, we've continued refining the technology and systems that Project Reset is built around. Despite our best efforts to keep everything on schedule, it's become clear that some additional time is needed to complete the final refinements and testing. The Christmas period also makes it difficult to guarantee consistent working availability across everyone involved, so I've decided that moving the start date is the most responsible decision."
  ].map(p).join("") + dates + p("I know a change of plans isn't ideal, particularly when you've placed your trust in something that is completely new to the industry. I don't take that trust lightly. I'd rather deliver Project Reset with its full intended capability than offer a version that has been rushed simply to meet an original date.") + terms
  : [
    `Dear ${first(name)}`,
    "After a great deal of thought, I've made the decision to move the opening date of Project Reset.",
    "Firstly, I want to personally apologise. I'm very aware that the original start date may already have been firmly in your plans and that you were looking forward to beginning January with a clear structure and a fresh sense of direction.",
    "Over recent weeks, we've continued refining the technology and systems that Project Reset is built around. Despite our best efforts to keep everything on schedule, it's become clear that some additional time is needed to complete the final refinements and testing.",
    "For me, the most important thing is that when you begin, you can immerse yourself fully in the process without unnecessary interruptions or technical issues getting in the way.",
    "The entire concept behind Project Reset is to give you a structured step by step guide that removes the daily negotiation within your own mind. By following the process, you can focus your energy on taking action, building consistency, supporting your nervous system and working towards your physical goals.",
    "I don't want to compromise that experience by opening the doors before every element is ready.",
    "With some final refinements still to complete and the Christmas period making it difficult to guarantee consistent working availability across everyone involved, I've decided that moving the start date is the most responsible decision."
  ].map(p).join("") + dates + [
    "This additional time will allow us to complete the final checks and ensure everything is ready before you begin your 21 day journey.",
    "I appreciate your patience and understanding.",
    "I know a change of plans isn't ideal, particularly when you've placed your trust in something that is completely new to the industry. I don't take that trust lightly. In fact, I feel a responsibility to repay it by delivering Project Reset with its full intended capability rather than offering a version that has been rushed or had corners cut simply to meet an original date."
  ].map(p).join("") + terms + p("Further info will follow in the new year with the start up assessments.");
  const html = layout(origin, { heading: "New start date", body, sign: "<b>Ellis Vine</b>" });
  return { subject: "Project Reset: new start date & terms to agree to", html, text: text(html) };
}
// Sent when someone who'd already reserved agrees on their private page
export function agreedEmail(origin, { name, amount, day, onboard, day1 }) {
  const html = layout(origin, {
    heading: "You're all set.",
    body: `<p style="margin:0 0 14px">Hi ${first(name)},</p>
<p style="margin:0 0 14px"><b>Thanks for agreeing to the Project Reset rules &amp; terms.</b> Your spot is confirmed.</p>
<p style="margin:0 0 14px">Your payment: <b>£${(amount / 100).toFixed(2).replace(/\.00$/, "")} on ${esc(day)}</b><br>Sign-up assessments open: <b>${esc(onboard)}</b><br>Day 1: <b>${esc(day1)}</b></p>
<p style="margin:0 0 14px">There's nothing else to do for now.</p>${bought(origin, "today")}`,
    button: { href: origin + "/terms", label: "Read the rules & terms" }
  });
  return { subject: "You've agreed to the Project Reset rules & terms", html, text: text(html) };
}
export function welcomeEmail(origin, { name, reserve, agreed }) {
  if (reserve) return reservedEmail(origin, { name, reserve, agreed });
  const html = layout(origin, {
    heading: "You're now part of the reset.",
    body: `<p style="margin:0 0 14px">Hi ${first(name)},</p>
<p style="margin:0 0 14px">Thank you for your order. You're now part of Project Reset.</p>
<p style="margin:0 0 14px"><b>Your access to the app will come to this email address in January, before we start.</b></p>
<p style="margin:0 0 14px">Until then, there's nothing you need to do.</p>${agreed ? bought(origin) : ""}`,
    foot: `Any questions? Email <a href="mailto:support@projectresetglv.co.uk" style="color:#4f7300">support@projectresetglv.co.uk</a>.`
  });
  return { subject: "You're in. Here's what happens next", html, text: text(html) };
}

// Reserve now, pay later: nothing's been taken yet, so this says when the card will be charged
const longDay = ymd => new Date(ymd + "T12:00:00Z").toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }).replace(",", "");
const oneLine = a => a ? [a.line1, a.line2, a.city, a.postcode].filter(Boolean).join(", ") : "";
function reservedEmail(origin, { name, reserve, agreed }) {
  const g = reserve.gift, who = reserve.giftTo ? esc(reserve.giftTo) : "";
  const html = layout(origin, {
    heading: g ? "Your gift is reserved." : "Your spot is reserved.",
    body: `<p style="margin:0 0 14px">Hi ${first(name)},</p>
<p style="margin:0 0 14px">${g ? `Thank you for reserving Project Reset as a gift${who ? ` for ${who}` : ""}. What a brilliant thing to give someone.` : "Thank you for reserving your spot. You're now part of Project Reset."}</p>
<p style="margin:0 0 14px"><b>Nothing has been taken today.</b> We'll charge <b>${esc(money(reserve.amount))}</b> to the card you added on <b>${esc(longDay(reserve.date))}</b>.</p>
${g ? `<p style="margin:0 0 14px"><b>We'll post a card in an envelope to ${esc(oneLine(reserve.address)) || "the address you gave us"} after 20 December.</b> Inside is ${who ? `${who}'s` : "their"} access to the app, ready for you to give.</p>
<p style="margin:0 0 14px">Until then, there's nothing you need to do. Just keep an eye out for the envelope.</p>`
  : `<p style="margin:0 0 14px"><b>Your access to the app will come to this email address in January, before we start.</b></p>
<p style="margin:0 0 14px">Until then, there's nothing you need to do.</p>`}${agreed ? bought(origin) : ""}`,
    foot: `Any questions, or need to change your card${g ? " or the address" : ""}? Email <a href="mailto:support@projectresetglv.co.uk" style="color:#4f7300">support@projectresetglv.co.uk</a>.`
  });
  return { subject: g ? "Your gift is reserved. Here's what happens next" : "Your spot is reserved. Here's what happens next", html, text: text(html) };
}
// When the reserved charge doesn't go through: a link to Stripe's page to pay another way
export function reservePaymentFailedEmail(origin, { name, amount, url }) {
  const html = layout(origin, {
    heading: "Your payment didn't go through.",
    body: `<p style="margin:0 0 14px">Hi ${first(name)},</p>
<p style="margin:0 0 14px">We tried to take the <b>${esc(money(amount))}</b> for your Project Reset spot today, but your card payment didn't go through. It happens, usually because a card has changed or the bank wants you to confirm it.</p>
<p style="margin:0 0 14px">You can pay on the secure page below, with the same card or a different one.</p>`,
    button: { href: url, label: "Pay for my spot" },
    foot: `Any questions? Email <a href="mailto:support@projectresetglv.co.uk" style="color:#4f7300">support@projectresetglv.co.uk</a>.`
  });
  return { subject: "Your Project Reset payment didn't go through", html, text: text(html) + `\n\nPay here: ${url}` };
}
export function coachReserveProblemEmail(origin, { name, email, amount, why, toldThem }) {
  const html = layout(origin, {
    heading: "A reserved payment failed",
    body: `<p style="margin:0 0 14px"><b>${esc(name)}</b> (${esc(email)}) reserved a spot, but their <b>${esc(money(amount))}</b> payment didn't go through.</p>
<p style="margin:0 0 14px">Stripe said: ${esc(why)}</p>
<p style="margin:0 0 14px">${toldThem ? "They've been emailed a link to pay. " : ""}You'll see it under Reservations in the coach view.</p>`,
    button: { href: origin + "/app", label: "Open the coach view" }
  });
  return { subject: `Reserved payment failed: ${name}`, html, text: text(html) };
}

// Sent when someone's 24 hours are up. Their numbers are only ever shown in the app, never in an email.
export function targetsReadyEmail(origin, { name }) {
  const html = layout(origin, {
    heading: "Your numbers are ready.",
    body: `<p style="margin:0 0 14px">Hi ${first(name)},</p>
<p style="margin:0 0 14px"><b>Your 3 daily minimums are in the app & Day Zero is open.</b> Log in to see them.</p>
<p style="margin:0 0 14px">Today is your set-up day. Go through the 3 short guides, then plan your food & your day.</p>
<p style="margin:0 0 14px"><b>Day 1 is tomorrow.</b> Start your Day Open as soon as you wake.</p>`.replace(/ & /g, " &amp; "),
    button: { href: origin + "/app", label: "See my numbers" }
  });
  return { subject: "Your numbers are ready. Today is Day Zero", html, text: text(html) + `\n\nLog in: ${origin}/app` };
}
const niceTime = t => new Date(t).toLocaleString("en-GB", { weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit", timeZone: "Europe/London" });
// To Ellis, 4 hours before someone's 24 hours are up, if their numbers still aren't set
export function coachSetNumbersEmail(origin, { name, at }) {
  const html = layout(origin, {
    heading: "Numbers still to set",
    body: `<p style="margin:0 0 14px"><b>${esc(name)}</b>'s numbers are due to appear in the app at <b>${esc(niceTime(at))}</b>, but they haven't been set yet.</p>
<p style="margin:0 0 14px">Set their protein & water before then. If you're late, they'll appear as soon as you save them & that day becomes their Day Zero.</p>`.replace(/ & /g, " &amp; "),
    button: { href: origin + "/app", label: "Set their numbers" }
  });
  return { subject: `Set ${name}'s numbers`, html, text: text(html) };
}

// Money from Stripe (in pence) as £119 or £99.50
const money = (pence, currency) => {
  const v = (Number(pence) || 0) / 100, c = String(currency || "gbp").toLowerCase();
  const n = v.toFixed(2).replace(/\.00$/, "");
  return c === "gbp" ? "£" + n : c === "eur" ? "€" + n : c === "usd" ? "$" + n : n + " " + c.toUpperCase();
};

// paid: { total, subtotal, discount, currency } in pence, from the Stripe checkout.
// promo: { code, coupon, madeFor } if they used a promotion code (madeFor = the email the app made that code for).
// welcomeSent: false if their welcome email couldn't be sent, so Ellis can send them an invite himself.
export function coachNewSignupEmail(origin, { name, email, paid, promo, welcomeSent = true, reserve, invoiceProblem }) {
  const p = paid || {};
  if (reserve) Object.assign(p, { total: reserve.amount, subtotal: reserve.full, discount: reserve.full - reserve.amount, currency: "gbp" });
  const priceLine = p.total == null ? "" : p.discount > 0
    ? `<b>${esc(money(p.total, p.currency))}</b> (${esc(money(p.subtotal, p.currency))}, with ${esc(money(p.discount, p.currency))} off)`
    : `<b>${esc(money(p.total, p.currency))}</b>`;
  let discountLine = "No discount used";
  if (promo && promo.code) {
    discountLine = `Code <b>${esc(promo.code)}</b>${promo.coupon ? ` (${esc(promo.coupon)})` : ""}`;
    if (promo.madeFor && promo.madeFor !== email) discountLine += `<br><span style="color:#6b7266">This code was made for ${esc(promo.madeFor)}, so it's been passed on.</span>`;
  } else if (p.discount > 0) discountLine = `${esc(money(p.discount, p.currency))} off${promo && promo.coupon ? ` (${esc(promo.coupon)})` : ""}`;
  const html = layout(origin, {
    heading: reserve ? "New reservation" : "New sign-up",
    body: `<p style="margin:0 0 14px"><b>${esc(name || "Someone")}</b> (${esc(email)}) has just ${reserve ? "reserved a spot on" : "bought"} Project Reset.</p>
<p style="margin:0 0 14px;line-height:1.7">${priceLine ? `${reserve ? `Pays on ${esc(longDay(reserve.date))}` : "Paid"}: ${priceLine}<br>` : ""}Discount: ${discountLine}</p>
${reserve ? `<p style="margin:0 0 14px;line-height:1.7">${reserve.gift ? `<b>It's a gift</b>${reserve.giftTo ? ` for ${esc(reserve.giftTo)}` : ""}. Post the card to:<br>${esc(oneLine(reserve.address))}` : "Not a gift, so there's nothing to post. They'll need their app access by email."}</p>` : ""}
${invoiceProblem ? `<p style="margin:0 0 14px"><b>Their card's saved, but the payment for ${esc(longDay(reserve.date))} couldn't be scheduled yet.</b> It'll try again automatically, or use Try again under Reservations in the coach view. Stripe said: ${esc(invoiceProblem)}</p>` : ""}
${welcomeSent ? `<p style="margin:0 0 14px">You'll get another email when they've sent their onboarding form.</p>` : `<p style="margin:0 0 14px"><b>Their welcome email couldn't be sent.</b> Make them an invite in the coach view (Invite a client) so they can get started.</p>`}`
  });
  return { subject: `${reserve ? "New reservation" : "New sign-up"}: ${name || email}`, html, text: text(html) };
}

export function coachOnboardedEmail(origin, { name, email, at }) {
  const html = layout(origin, {
    heading: "Onboarding form in",
    body: `<p style="margin:0 0 14px"><b>${esc(name)}</b> (${esc(email)}) has sent their onboarding form.</p>
<p style="margin:0 0 14px">Set their protein &amp; water. Steps are the standard daily minimum of 10,000. They won't see their numbers until <b>${esc(niceTime(at))}</b>, however early you set them. The app emails them then.</p>`,
    button: { href: origin + "/app", label: "Set their numbers" }
  });
  return { subject: `${name} has sent their onboarding form`, html, text: text(html) };
}

// Something on the community board has been reported
export function coachReportEmail(origin, { kind, body, author, reason, count, hidden }) {
  const what = kind === "comment" ? "comment" : "post";
  const html = layout(origin, {
    heading: hidden ? "Board post hidden" : "Board report",
    body: `<p style="margin:0 0 14px">A ${what} by <b>${esc(author)}</b> on the community board has been reported${count > 1 ? ` ${count} times` : ""}: <b>${esc(reason)}</b>.</p>
<p style="margin:0 0 14px;padding:12px 14px;border-left:4px solid #a9e80c;background:#f3f7ec">${esc(String(body || "").slice(0, 400))}</p>
<p style="margin:0 0 14px">${hidden ? "It's now hidden from everyone until you look at it." : "It's hidden for whoever reported it. Everyone else still sees it."} In the app, open <b>Community board</b> to remove it or keep it.</p>`,
    button: { href: origin + "/app", label: "Review it" }
  });
  return { subject: hidden ? `A board ${what} is hidden after ${count} reports` : `A board ${what} has been reported`, html, text: text(html) };
}

// ---------- sending ----------
// Clean up whatever got pasted: spaces, line breaks, quotes, a stray "Bearer "
const resendKey = env => String(env.RESEND_API_KEY || "").replace(/^\s*bearer\s+/i, "").replace(/[\s"'\u200b\u00a0]/g, "");
// A safe hint of the key the app is using (start, end and length), to compare with Resend's dashboard
const keyHint = env => { const k = resendKey(env); return k ? `${k.slice(0, 6)}...${k.slice(-3)} (${k.length} characters)` : "none"; };
export async function sendEmail(env, to, msg) {
  if (!env.RESEND_API_KEY || !env.EMAIL_FROM || !to || (Array.isArray(to) && !to.length)) return { skipped: !env.RESEND_API_KEY ? "no RESEND_API_KEY" : !env.EMAIL_FROM ? "no EMAIL_FROM" : "no recipient" };
  try {
    const r = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { "authorization": `Bearer ${resendKey(env)}`, "content-type": "application/json" },
      body: JSON.stringify({ from: env.EMAIL_FROM, to: Array.isArray(to) ? to : [to], subject: msg.subject, html: msg.html, text: msg.text })
    });
    if (!r.ok) { const body = await r.text(); console.log("Resend error", r.status, body); return { ok: false, status: r.status, error: body.slice(0, 300), key: keyHint(env) }; }
    return { ok: true };
  } catch (e) { console.log("Resend failed", e && e.message); return { ok: false, error: String(e && e.message) }; }
}

// Where Ellis's alerts go
export async function coachEmails(env, db) {
  if (env.NOTIFY_EMAIL) return String(env.NOTIFY_EMAIL).split(",").map(s => s.trim()).filter(Boolean);
  const rows = await db.prepare("SELECT email FROM users WHERE role = 'coach'").all();
  return (rows.results || []).map(r => r.email);
}

// ---------- Stripe webhook signature (Stripe-Signature: t=...,v1=...) ----------
export async function verifyStripe(payload, header, secret) {
  if (!header || !secret) return false;
  const parts = header.split(",").map(p => p.split("="));
  const t = (parts.find(p => p[0] === "t") || [])[1];
  const sigs = parts.filter(p => p[0] === "v1").map(p => p[1]);
  if (!t || !sigs.length || Math.abs(Date.now() / 1000 - Number(t)) > 600) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = [...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${t}.${payload}`)))].map(b => b.toString(16).padStart(2, "0")).join("");
  return sigs.some(s => s.length === mac.length && [...s].reduce((r, c, i) => r | (c.charCodeAt(0) ^ mac.charCodeAt(i)), 0) === 0);
}

function niceDay(ymd, add = 0) { const d = new Date(ymd + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + add); return d.toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" }); }
