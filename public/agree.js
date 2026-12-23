/* The rules & tick boxes people agree to before they pay (reserve page) or before they start (sign-up in the app).
   This is the one copy of the rules the website & app both use. The full terms are at /terms (public/terms.html) & the food list at /food-list.
   If you change the wording, change the version here, TERMS_VERSION in src/api.js & the date on public/terms.html. */
window.PR_AGREE={
  version:"2026-12-23",
  lead:"These apply every day for all 21 days straight through with no days off, weekends included.",
  why:"Every rule supports the others, so breaking one or skipping steps within the process weakens them all. Project Reset works on your nervous system, mindset & physical health together. It’s designed to reset your entire system, restore the connection between your nervous system, your mind & your body, give you the energy you want & allow you to progress your physique towards your goals.",
  rules:[
    {k:"minimums",h:"Your 3 non-negotiables",d:"Daily minimums. Hit all 3, every day.",items:[
      ["Steps","10,000."],
      ["Protein","your minimum, set from your assessment."],
      ["Water","your minimum, set from your assessment. Drink 250 to 500ml on waking, then water with every meal."]],
      tick:"I agree to hit all 3 non-negotiables, every day."},
    {k:"day",h:"Your day",items:[
      ["The process","complete every required step in the app, every day: Day Open, meals, training & Day Close."],
      ["Day Open","start as soon as you wake. Complete a Turn It Up choice to raise your heart rate, such as a workout, outdoor cardio or cold therapy. Get outside within 30 minutes."],
      ["Day Close","complete it once your main tasks are done. Plan tomorrow."],
      ["Social media","none until Day Open is complete. None in the hour before bed."]],
      tick:"I agree to complete the process every day & follow the social media rule."},
    {k:"food",h:"Your food & drink",items:[
      ["Food","only eat from the {food}. No processed versions. No added sugar, processed sauces, preservatives or flavourings, unless listed."],
      ["Meals","minimum 3 a day, with protein in every one. Eat the first within 90 minutes of waking. No weighing or tracking any food other than protein."],
      ["Fruit & veg","minimum 3 fruit & 3 veg a day, across 3 separate times, with or around meals."],
      ["Carbs","only in the meals before & after training & your final meal."],
      ["How you eat","only in a calm, parasympathetic (rest & digest) state, with your full attention. Walk afterwards when the app tells you to."],
      ["Caffeine","maximum 2 drinks a day. No coffee straight after waking, unless lifting first thing. None within 5 hours of sleep, unless needed before training."],
      ["Banned","alcohol, nicotine, vapes & recreational drugs. Keep taking any medication as prescribed."]],
      tick:"I agree to the food & drink rules."},
    {k:"training",h:"Your training & body",items:[
      ["Training","weights or a bodyweight home workout, minimum 3 times a week."],
      ["Scales","weigh yourself twice only: at your sign-up assessment & your final assessment. Do not weigh yourself at any other time."]],
      tick:"I agree to the training & scales rules."},
    {k:"part",h:"Taking part",items:[
      ["Honesty","log your steps, protein, water & meals truthfully, every day. Complete every assessment honestly: sign-up & Days 7, 14 & 21."],
      ["Your start","your numbers & Day Zero unlock exactly 24 hours after your assessment. Day Zero is your set-up day: go through the guides & plan your Day 1. Day 1 is the next day. No delays."],
      ["Support","technical app problems only. No coaching advice. Email support@projectresetglv.co.uk about app problems, payment, cancelling, medication or health concerns."]],
      tick:"I agree to log honestly, start on time & use support as set out above."},
    {k:"health",h:"When a rule doesn’t suit your body",items:[
      ["","Your health comes before any rule. Do not follow a rule or target that conflicts with an allergy, an injury, a medical condition or advice you’ve been given about your health. Email support@projectresetglv.co.uk & we’ll look at your targets."],
      ["Medication","never stop prescribed medication because of these rules. If you have any concerns about whether it would interfere with Project Reset, email support@projectresetglv.co.uk. Anything we tell you is guidance that applies to Project Reset only. It isn’t medical advice & we’re not responsible for your medication or the decisions you make about it. For those, speak to your pharmacist or prescriber."]],
      tick:"I agree to put my health first & I won’t stop any prescribed medication because of these rules."}
  ],
  final:{
    rules:["The rules","I’ve read the Project Reset rules, checked the {food} works for me & I agree to follow the rules for all 21 days. I understand that breaking any of them will make Project Reset less effective, that I’m responsible for my own results & that no specific result is promised."],
    terms:["The terms & payment","I agree to the {terms} & I authorise Project Reset to charge the price shown when I buy, or on the date shown if I reserved before launch."],
    // Someone using a gift isn't paying, so they agree to the terms without the payment part
    termsGift:["The terms","I agree to the {terms}."],
    starting:["Starting & refunds","I ask for & agree to my programme starting 24 hours after I complete my assessment, even if that’s within my 14 days. I understand that once my numbers appear in the app, I lose my right to cancel & can’t get a refund, unless I qualify for the 5 day guarantee."]
  },
  missing:"You need to agree to the rules & terms to join Project Reset. If they’re not for you, that’s fine. Nothing has been charged.",
  /* Which boxes someone ticks. "buy": before paying. "gift": using a gift bought on these terms.
     "earlier": bought before these terms, so they agree to the rules & keep the terms they bought on. */
  keys(mode){const r=this.rules.map(x=>x.k);return mode==="earlier"?[...r,"rules"]:mode==="gift"?[...r,"rules","termsGift","starting"]:[...r,"rules","terms","starting"]},
  esc(s){return String(s).replace(/&/g,"&amp;").replace(/</g,"&lt;")},
  text(s){return this.esc(s).replace("{food}",'<a href="/food-list" target="_blank" rel="noopener">approved food list</a>').replace("{terms}",'<a href="/terms" target="_blank" rel="noopener">terms &amp; conditions</a>').replace(/support@projectresetglv\.co\.uk/g,'<a href="mailto:support@projectresetglv.co.uk">$&</a>')},
  box(k,html,on){return `<label class="ag-tick"><input type="checkbox" data-agree="${k}"${on?" checked":""}><span>${html}</span></label>`},
  // on: the boxes already ticked, so the app can redraw without losing them
  html(mode,on){const t=on||{},ks=this.keys(mode);
    return `<div class="ag"><p class="ag-lead">${this.esc(this.lead)} <b>${this.esc(this.why)}</b></p>${this.rules.map(r=>`<section class="ag-sec"><h3>${this.esc(r.h)}</h3>${r.d?`<p>${this.esc(r.d)}</p>`:""}<ol>${r.items.map(([b,x])=>`<li>${b?`<b>${this.esc(b)}:</b> `:""}${this.text(x)}</li>`).join("")}</ol>${this.box(r.k,this.esc(r.tick),t[r.k])}</section>`).join("")}<section class="ag-sec ag-final"><h3>Before you ${mode==="buy"?"pay":"start"}</h3>${Object.keys(this.final).filter(k=>ks.includes(k)).map(k=>this.box(k,`<b>${this.esc(this.final[k][0])}:</b> ${this.text(this.final[k][1])}`,t[k])).join("")}</section></div>`},
  left(mode,on){return this.keys(mode).filter(k=>!(on||{})[k])}
};
