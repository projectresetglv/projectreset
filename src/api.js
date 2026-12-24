// Project Reset API, running in the Worker (see worker.js) with a D1 database.
// Bindings: DB = the D1 database (wrangler.jsonc), SETUP_KEY = secret used once to create Ellis's coach account.
// Emails and Stripe: see email.js. STRIPE_WEBHOOK_SECRET turns on invite-only onboarding (the link in the welcome email).
import { welcomeEmail, agreedEmail, datesMovedEmail, targetsReadyEmail, coachSetNumbersEmail, coachNewSignupEmail, coachOnboardedEmail, coachReportEmail, sendEmail, coachEmails, verifyStripe, reservePaymentFailedEmail, coachReserveProblemEmail } from "./email.js";

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('coach','client')),
    pw_hash TEXT NOT NULL,
    pw_salt TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    form TEXT,
    targets TEXT,
    start_date TEXT,
    created_at TEXT NOT NULL,
    assigned_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS logs (
    user_id TEXT NOT NULL,
    date TEXT NOT NULL,
    data TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (user_id, date)
  )`,
  `CREATE TABLE IF NOT EXISTS notes (
    client_id TEXT PRIMARY KEY,
    text TEXT NOT NULL,
    at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
  // Onboarding and weekly check-in photos (body photos, steps and screen time screenshots), resized in the browser first
  `CREATE TABLE IF NOT EXISTS photos (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    slot TEXT NOT NULL,
    mime TEXT NOT NULL,
    data TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  // The 1 to 10 assessment: before starting, then Day 7, 14 and 21
  `CREATE TABLE IF NOT EXISTS assessments (
    user_id TEXT NOT NULL,
    slot TEXT NOT NULL,
    data TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (user_id, slot)
  )`
];
// Invites: one per Stripe checkout. The welcome email links to /start?invite=TOKEN.
SCHEMA.push(`CREATE TABLE IF NOT EXISTS invites (
    token TEXT PRIMARY KEY,
    session_id TEXT UNIQUE,
    email TEXT NOT NULL,
    name TEXT,
    customer TEXT,
    created_at TEXT NOT NULL,
    used_at TEXT,
    user_id TEXT
  )`);
// Discount codes Ellis makes for a mailing list: one-use Stripe promotion codes, one per email
SCHEMA.push(`CREATE TABLE IF NOT EXISTS promo_codes (
    code TEXT PRIMARY KEY,
    coupon TEXT NOT NULL,
    email TEXT NOT NULL,
    name TEXT,
    stripe_id TEXT,
    expires TEXT,
    created_at TEXT NOT NULL,
    UNIQUE (coupon, email)
  )`);
// Leaderboard profile pictures: small squares, resized in the browser first. users.avatar holds the current picture's id.
SCHEMA.push(`CREATE TABLE IF NOT EXISTS avatars (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    mime TEXT NOT NULL,
    data TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`);
// Meal photos (Ellis, 23 Dec): a picture of a saved meal (favourite) or a logged meal, resized in the browser first.
// Seen by its owner & the coach, & by other members when it's on a favourite shared in Meals by others.
// estimate: the last protein estimate made from it ({ key: the foods it was made with, out }), only ever a suggestion.
SCHEMA.push(`CREATE TABLE IF NOT EXISTS meal_photos (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    mime TEXT NOT NULL,
    data TEXT NOT NULL,
    created_at TEXT NOT NULL,
    estimate TEXT,
    estimated_at TEXT
  )`);
SCHEMA.push(`CREATE INDEX IF NOT EXISTS meal_photos_user ON meal_photos (user_id)`);
// How many photo estimates each member has asked for each day (a cap keeps the AI costs in check)
SCHEMA.push(`CREATE TABLE IF NOT EXISTS ai_uses (
    user_id TEXT NOT NULL,
    day TEXT NOT NULL,
    n INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id, day)
  )`);
const MEAL_PHOTO_MAX = 300, AI_PER_DAY = 25;
// Protein from a meal photo, with Anthropic's API (the ANTHROPIC_API_KEY secret in Cloudflare; AI_MODEL can change the model).
// The member sees the number, can change it & confirms it by saving. Throws if anything goes wrong.
async function estimateProtein(env, mime, data, items) {
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({
      model: env.AI_MODEL || "claude-sonnet-5-5", max_tokens: 400,
      system: "You estimate the protein in a photo of one meal, for a nutrition coaching app. Judge portion sizes from the plate, cutlery, hands & packaging. Give a realistic best estimate, not a cautious one. Reply with JSON only, no other text.",
      messages: [{ role: "user", content: [
        { type: "image", source: { type: "base64", media_type: mime, data } },
        { type: "text", text: (items.length ? "The person says this meal contains: " + items.join(", ") + ".\n" : "") +
          'Estimate the total grams of protein in everything shown. Reply exactly as JSON: {"food": true or false (false if this is not a photo of food), "protein_g": number, "low_g": number, "high_g": number, "seen": "a short list of what you can see, with rough portions, under 25 words"}' }
      ] }]
    })
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error("AI " + r.status + ": " + ((d.error && d.error.message) || ""));
  const txt = ((d.content || []).find(c => c && c.type === "text") || {}).text || "";
  const m = txt.match(/\{[\s\S]*\}/);
  if (!m) throw new Error("No estimate in the reply");
  const j = JSON.parse(m[0]), g = v => Math.max(0, Math.min(400, Math.round(Number(v) || 0)));
  const seen = String(j.seen || "").slice(0, 200);
  if (j.food === false) return { food: false, protein: null, low: null, high: null, seen };
  const protein = g(j.protein_g);
  return { food: true, protein, low: Math.min(protein, g(j.low_g)), high: Math.max(protein, g(j.high_g)), seen };
}
// Reserve now, pay later: the buyer saves a card on Stripe's page (nothing is taken), then a Stripe
// invoice charges it automatically on the charge date. status: started (sent to Stripe), needs_invoice
// (card saved but the invoice couldn't be made yet), scheduled, paid, failed or cancelled.
SCHEMA.push(`CREATE TABLE IF NOT EXISTS reservations (
    session_id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    email TEXT NOT NULL,
    address TEXT,
    amount INTEGER NOT NULL,
    full_amount INTEGER NOT NULL,
    code TEXT,
    promo_id TEXT,
    single_use INTEGER,
    charge_date TEXT NOT NULL,
    status TEXT NOT NULL,
    customer TEXT,
    setup_intent TEXT,
    payment_method TEXT,
    invoice_id TEXT,
    item_id TEXT,
    invoice_url TEXT,
    error TEXT,
    consent_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT,
    gift INTEGER,
    gift_to TEXT
  )`);
// Respect: one member giving another a high five, at most once a day each
SCHEMA.push(`CREATE TABLE IF NOT EXISTS respects (
    from_id TEXT NOT NULL,
    to_id TEXT NOT NULL,
    date TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (from_id, to_id, date)
  )`);
// Teams: members make a team (a running club, friends), share its join code & get a leaderboard of their own.
// The member who made it is its admin. Test accounts only ever meet test accounts.
SCHEMA.push(`CREATE TABLE IF NOT EXISTS teams (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    code TEXT NOT NULL UNIQUE,
    admin_id TEXT NOT NULL,
    test INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  )`);
SCHEMA.push(`CREATE TABLE IF NOT EXISTS team_members (
    team_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    joined_at TEXT NOT NULL,
    PRIMARY KEY (team_id, user_id)
  )`);
// The community board: members post, others comment. Anyone can report a post or comment (it disappears for them) or block
// its author (neither sees the other's posts, comments or leaderboard row). 3 reports hide it for everyone until Ellis looks.
// The coach can remove anything & pin his own posts. Test accounts only ever see test accounts' posts (and the coach's).
SCHEMA.push(`CREATE TABLE IF NOT EXISTS posts (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    body TEXT NOT NULL,
    test INTEGER NOT NULL DEFAULT 0,
    pinned INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    removed_at TEXT
  )`);
SCHEMA.push(`CREATE INDEX IF NOT EXISTS posts_at ON posts (created_at)`);
SCHEMA.push(`CREATE TABLE IF NOT EXISTS post_comments (
    id TEXT PRIMARY KEY,
    post_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at TEXT NOT NULL,
    removed_at TEXT
  )`);
SCHEMA.push(`CREATE INDEX IF NOT EXISTS post_comments_post ON post_comments (post_id)`);
SCHEMA.push(`CREATE TABLE IF NOT EXISTS reports (
    kind TEXT NOT NULL,
    item_id TEXT NOT NULL,
    reporter_id TEXT NOT NULL,
    reason TEXT,
    created_at TEXT NOT NULL,
    resolved_at TEXT,
    PRIMARY KEY (kind, item_id, reporter_id)
  )`);
SCHEMA.push(`CREATE TABLE IF NOT EXISTS blocks (
    blocker_id TEXT NOT NULL,
    blocked_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (blocker_id, blocked_id)
  )`);
const POST_MAX = 1000, COMMENT_MAX = 500, POSTS_A_DAY = 10, COMMENTS_A_DAY = 60, HOLD_AT = 3, BOARD_PAGE = 25;
const REPORT_WHY = { unkind: "Unkind or bullying", spam: "Spam or selling", unsafe: "Worrying or unsafe", other: "Something else" };
const boardText = (v, max) => String(v || "").replace(/\r\n?/g, "\n").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim().slice(0, max);
const TEAM_MAX = 50, TEAMS_EACH = 5, CODE_CH = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const teamCode = () => Array.from(crypto.getRandomValues(new Uint8Array(6)), b => CODE_CH[b % CODE_CH.length]).join("");
const teamName = v => String(v || "").replace(/\s+/g, " ").trim().slice(0, 40);
const SLOTS = ["start", "d7", "d14", "d21"];
const PHOTO_KINDS = ["clothed", "front", "side", "back", "face", "steps", "screentime"];

// Steps: a standard daily minimum of 10,000 (Ellis, 24 Dec). The coach assigns protein & water only; any stored steps figure reads as this.
const STEPS_TARGET = 10000;
const targetsOf = u => { let t = null; try { t = u && u.targets ? JSON.parse(u.targets) : null; } catch (e) { t = null; } return t && typeof t === "object" ? { ...t, steps: STEPS_TARGET } : null; };
let schemaReady = false;
async function ensureSchema(db) {
  if (schemaReady) return;
  await db.batch(SCHEMA.map(q => db.prepare(q)));
  // Stored steps figures become the standard 10,000 minimum (24 Dec): current clients, test accounts & the saved weekly defaults
  try { await db.prepare("UPDATE users SET targets = json_set(targets, '$.steps', ?) WHERE targets IS NOT NULL AND json_valid(targets) AND IFNULL(json_extract(targets, '$.steps'), 0) != ?").bind(STEPS_TARGET, STEPS_TARGET).run(); } catch (e) { /* older SQLite without JSON: targetsOf still reads 10,000 */ }
  // Added after launch: test accounts
  try { await db.prepare("ALTER TABLE users ADD COLUMN test INTEGER NOT NULL DEFAULT 0").run(); } catch (e) { /* already there */ }
  try { await db.prepare("ALTER TABLE users ADD COLUMN intro TEXT").run(); } catch (e) { /* already there */ }
  try { await db.prepare("ALTER TABLE users ADD COLUMN prefs TEXT").run(); } catch (e) { /* already there */ }
  // Leaderboard profile: a username (unique, any capitals) & a picture
  try { await db.prepare("ALTER TABLE users ADD COLUMN username TEXT").run(); } catch (e) { /* already there */ }
  try { await db.prepare("ALTER TABLE users ADD COLUMN avatar TEXT").run(); } catch (e) { /* already there */ }
  try { await db.prepare("CREATE UNIQUE INDEX IF NOT EXISTS users_username ON users (lower(username))").run(); } catch (e) { /* older SQLite */ }
  // Reservations bought as a gift: only gifts have a postal address (for the card with the app access)
  try { await db.prepare("ALTER TABLE reservations ADD COLUMN gift INTEGER").run(); } catch (e) { /* already there */ }
  try { await db.prepare("ALTER TABLE reservations ADD COLUMN gift_to TEXT").run(); } catch (e) { /* already there */ }
  // The rules & terms: who agreed to what & when
  await db.prepare("CREATE TABLE IF NOT EXISTS agreements (id TEXT PRIMARY KEY, mode TEXT NOT NULL, version TEXT NOT NULL, boxes TEXT NOT NULL, email TEXT, session_id TEXT, user_id TEXT, agreed_at TEXT NOT NULL)").run();
  try { await db.prepare("ALTER TABLE reservations ADD COLUMN dates_email_at TEXT").run(); } catch (e) { /* already there */ }
  try { await db.prepare("ALTER TABLE reservations ADD COLUMN agree_code TEXT").run(); } catch (e) { /* already there */ }
  try { await db.prepare("ALTER TABLE reservations ADD COLUMN mail_name TEXT").run(); } catch (e) { /* already there */ }
  try { await db.prepare("ALTER TABLE users ADD COLUMN reminded_at TEXT").run(); } catch (e) { /* already there */ }
  schemaReady = true;
}

const SESSION_DAYS = 60;
const COOKIE = "pr_session";
const enc = new TextEncoder();

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } });
const err = (status, message) => json({ error: message }, status);

const b64 = buf => btoa(String.fromCharCode(...new Uint8Array(buf)));
const randomId = (bytes = 16) => {
  const a = crypto.getRandomValues(new Uint8Array(bytes));
  return [...a].map(x => x.toString(16).padStart(2, "0")).join("");
};
async function sha256(s) {
  return b64(await crypto.subtle.digest("SHA-256", enc.encode(s)));
}
async function hashPassword(password, saltB64) {
  const salt = saltB64 ? Uint8Array.from(atob(saltB64), c => c.charCodeAt(0)) : crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: 100000 }, key, 256);
  return { hash: b64(bits), salt: b64(salt) };
}
function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
const londonToday = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
const cleanEmail = e => String(e || "").trim().toLowerCase();
const validEmail = e => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);

async function readBody(request, max = 200000) {
  const text = await request.text();
  if (text.length > max) throw new Error("too large");
  return text ? JSON.parse(text) : {};
}

function cookieFor(token, request) {
  const secure = new URL(request.url).protocol === "https:" ? "; Secure" : "";
  return `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${secure}`;
}
const clearCookie = `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;

async function startSession(db, userId, request) {
  const token = randomId(32);
  await db.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)")
    .bind(await sha256(token), userId, Date.now() + SESSION_DAYS * 86400000).run();
  return cookieFor(token, request);
}
async function currentUser(db, request) {
  const m = (request.headers.get("cookie") || "").match(new RegExp(`(?:^|; )${COOKIE}=([a-f0-9]+)`));
  if (!m) return null;
  const row = await db.prepare(
    "SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?"
  ).bind(await sha256(m[1]), Date.now()).first();
  return row || null;
}

// What the browser is allowed to see about a user
const publicUser = u => ({
  id: u.id, email: u.email, name: u.name, role: u.role, status: u.status,
  form: u.form ? JSON.parse(u.form) : null,
  targets: targetsOf(u),
  start_date: u.start_date, created_at: u.created_at, assigned_at: u.assigned_at, test: !!u.test,
  intro: u.intro ? JSON.parse(u.intro) : {},
  prefs: u.prefs ? JSON.parse(u.prefs) : {},
  username: u.username || null, avatar: u.avatar || null
});

// Usernames for the leaderboard: 3 to 20 letters, numbers, full stops or underscores. Returns [cleaned, error].
const USERNAME_RESERVED = ["ellis", "ellisvine", "coach", "admin", "projectreset", "growlikevines", "glv", "support", "moderator", "you"];
const USERNAME_BLOCKED = ["fuck", "shit", "cunt", "nigg", "fagg", "wank", "twat", "slut", "whore", "bitch", "rape", "nazi"];
function checkUsername(raw) {
  const u = String(raw == null ? "" : raw).trim().replace(/^@+/, "");
  if (!u) return [null, ""];
  if (u.length < 3 || u.length > 20) return [null, "Usernames are 3 to 20 characters."];
  if (!/^[A-Za-z0-9._]+$/.test(u)) return [null, "Use letters, numbers, full stops or underscores, with no spaces."];
  const flat = u.toLowerCase().replace(/[._]/g, "").replace(/scunthorp/g, "");
  if (USERNAME_RESERVED.includes(flat) || ["projectreset", "growlikevines", "ellisvine", "admin"].some(w => flat.includes(w))) return [null, "That username's reserved. Try another."];
  const leet = flat.replace(/[013457]/g, c => ({ 0: "o", 1: "i", 3: "e", 4: "a", 5: "s", 7: "t" })[c]);
  if (USERNAME_BLOCKED.some(w => leet.includes(w) || leet.replace(/i/g, "l").includes(w) || flat.replace(/[0-9]/g, "").includes(w))) return [null, "Pick a different username."];
  return [u, ""];
}
async function usernameTaken(db, u, exceptId) {
  return !!(await db.prepare("SELECT id FROM users WHERE lower(username) = lower(?) AND id != ?").bind(u, exceptId || "").first());
}
// Saves a picture (a data URL from the browser) as the user's leaderboard picture, replacing any old one. null removes it.
async function setAvatar(db, userId, dataUrl) {
  const del = db.prepare("DELETE FROM avatars WHERE user_id = ?").bind(userId);
  if (dataUrl === null) { await db.batch([del, db.prepare("UPDATE users SET avatar = NULL WHERE id = ?").bind(userId)]); return null; }
  const m = String(dataUrl || "").match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
  if (!m) throw new Error("That picture couldn't be read. Try a JPG or PNG.");
  if (m[2].length > 200000) throw new Error("That picture is too large. Try a smaller one.");
  const id = randomId();
  await db.batch([del,
    db.prepare("INSERT INTO avatars (id, user_id, mime, data, created_at) VALUES (?, ?, ?, ?, ?)").bind(id, userId, m[1], m[2], new Date().toISOString()),
    db.prepare("UPDATE users SET avatar = ? WHERE id = ?").bind(id, userId)]);
  return id;
}

// ---------- the rules & terms people agree to ----------
// Same version as public/agree.js, which holds the wording. The boxes: 6 sets of rules, then the final ones.
const TERMS_VERSION = "2026-12-23";
const RULE_BOXES = ["minimums", "day", "food", "training", "part", "health", "rules"];
const AGREE_BOXES = { buy: [...RULE_BOXES, "terms", "starting"], gift: [...RULE_BOXES, "termsGift", "starting"], earlier: RULE_BOXES };
const MUST_AGREE = "You need to agree to the rules & terms to join Project Reset. Tick every box to carry on.";
// b.agree = { version, ticks: { minimums: true, ... } }: every box has to be ticked, on the wording that's live now
function agreeError(agree, mode) {
  const a = agree || {}, t = a.ticks || {};
  if (a.version !== TERMS_VERSION) return "The rules & terms have been updated. Refresh the page & read them again.";
  return AGREE_BOXES[mode].every(k => t[k] === true) ? "" : MUST_AGREE;
}
const saveAgreement = (db, a) => db.prepare("INSERT INTO agreements (id, mode, version, boxes, email, session_id, user_id, agreed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
  .bind(a.id || randomId(), a.mode, TERMS_VERSION, JSON.stringify(AGREE_BOXES[a.mode]), a.email || null, a.session || null, a.user || null, new Date().toISOString()).run();
// What someone using an invite still has to agree to before they start: "" (they agreed when they paid), "gift" (they're using
// someone else's purchase, or never saw the boxes) or "earlier" (bought before these terms, so they only agree to the rules)
// Who the new dates email & agree page are addressed to: the name Ellis typed, or whoever it was reserved for
const greetName = r => r.mail_name || (r.gift && r.gift_to) || r.name;
async function agreeModeFor(db, inv) {
  if (!inv) return "gift";
  const a = await db.prepare("SELECT id FROM agreements WHERE session_id = ? AND mode = 'buy' LIMIT 1").bind(inv.session_id).first();
  const r = await db.prepare("SELECT gift FROM reservations WHERE session_id = ?").bind(inv.session_id).first();
  if (a) return r && r.gift ? "gift" : "";
  // These terms went live when the first person ticked them, so anyone who bought before that keeps the terms they bought on
  const live = await db.prepare("SELECT MIN(agreed_at) AS at FROM agreements WHERE mode = 'buy'").first();
  if (!live || !live.at || inv.created_at < live.at) return "earlier";
  return "gift";
}

// ---------- the 24 hour countdown ----------
const DAY_MS = 86400000;
// Midnight in London at the start of a day, as a time
function londonMidnight(ymd) {
  const t = Date.parse(ymd + "T00:00:00Z"), h = Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", hourCycle: "h23" }).format(new Date(t)));
  return t - h * 3600000;
}
const londonDate = t => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(t));
// When someone's numbers & Day Zero unlock: exactly 24 hours after they send their assessment, & never before the launch's Day Zero
function unlockAt(u, launch) {
  const t = Date.parse(u.created_at) + DAY_MS;
  return launch && !u.test ? Math.max(t, londonMidnight(dayBefore(launch))) : t;
}
// Start everyone whose countdown has finished & whose numbers are set. Runs every minute (worker.js) & whenever one of them opens the app.
// Each person is only started once, so they only get one email.
async function unlockDue(env, db, origin, onlyId) {
  const launch = await getLaunch(db), now = Date.now();
  const q = "SELECT * FROM users WHERE role = 'client' AND status = 'pending' AND targets IS NOT NULL";
  const { results } = onlyId ? await db.prepare(q + " AND id = ?").bind(onlyId).all() : await db.prepare(q).all();
  let started = 0;
  for (const u of results || []) {
    if (unlockAt(u, launch) > now) continue;
    // Day Zero is the day their numbers appear. If they were set late, that's the day they were set.
    const at = Math.max(unlockAt(u, launch), Date.parse(u.assigned_at || "") || 0);
    const w = await db.prepare("UPDATE users SET status = 'active', start_date = ? WHERE id = ? AND status = 'pending'").bind(londonDate(at), u.id).run();
    if (w && w.meta && w.meta.changes === 0) continue;
    started++;
    if (!u.test) await sendEmail(env, u.email, targetsReadyEmail(origin, { name: u.name }));
  }
  return started;
}
// Remind Ellis once, 4 hours before someone's countdown ends, if their numbers still aren't set
async function remindDue(env, db, origin) {
  const launch = await getLaunch(db), now = Date.now();
  const { results } = await db.prepare("SELECT * FROM users WHERE role = 'client' AND status = 'pending' AND targets IS NULL AND reminded_at IS NULL AND test = 0").all();
  for (const u of results || []) {
    const at = unlockAt(u, launch);
    if (at - now > 4 * 3600000) continue;
    const w = await db.prepare("UPDATE users SET reminded_at = ? WHERE id = ? AND reminded_at IS NULL").bind(new Date().toISOString(), u.id).run();
    if (w && w.meta && w.meta.changes === 0) continue;
    await sendEmail(env, await coachEmails(env, db), coachSetNumbersEmail(origin, { name: u.name, at }));
  }
}
export async function everyMinute(env) {
  await ensureSchema(env.DB);
  const origin = String(env.APP_URL || "https://projectresetglv.co.uk").replace(/\/$/, "");
  await unlockDue(env, env.DB, origin);
  await remindDue(env, env.DB, origin);
}

// The three intro videos, watched in order after the onboarding form
const INTRO_VIDEOS = ["overview", "meals", "workout"];

// Day 1 for everyone who joins before it (pre-purchases). "" means no start date: clients start straight away.
const DEFAULT_LAUNCH = "";
const LAUNCH_DAY = "2027-01-11"; // the first Day 1, shown on the agree page if the coach area has no Day 1 set
// Stripe's own checkout (pay now or Klarna). People are only sent here after they've agreed to the rules & terms.
const CHECKOUT_LINK = "https://buy.stripe.com/7sY6oJ2oreAh4qpet15c42f";
async function getLaunch(db) {
  const r = await db.prepare("SELECT value FROM settings WHERE key = 'launch'").first();
  return r ? String(JSON.parse(r.value).date || "") : DEFAULT_LAUNCH;
}
// Date sums on YYYY-MM-DD strings (noon UTC, so clock changes never shift the day)
const ymdAdd = (ymd, n) => { const d = new Date(ymd + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const ymdDiff = (a, b) => Math.round((Date.parse(b + "T12:00:00Z") - Date.parse(a + "T12:00:00Z")) / 86400000);
// "Sarah Jones" → "Sarah J." for the leaderboard: other members only ever see a first name & initial
const shortName = n => { const w = String(n || "").trim().split(/\s+/).filter(Boolean); return !w.length ? "Member" : w.length === 1 ? w[0] : `${w[0]} ${w[w.length - 1][0].toUpperCase()}.`; };
// ---------- a day at a glance (community page & member profiles) ----------
const DAY_OPEN = ["m1", "m2", "m3", "m4"], DAY_CLOSE = ["e1", "e2", "e3", "e5"]; // the Day Open & Day Close steps (public/index.html MORNING & EVENING)
const isHM = v => typeof v === "string" && /^\d\d:\d\d$/.test(v);
// The time a set of steps was finished (the latest tick), or "" if not all done
const doneAt = (l, ks) => ks.every(k => l[k]) ? (ks.map(k => l[k]).filter(isHM).sort().pop() || "done") : "";
function dayGlance(l) {
  const oxy = Array.isArray(l.oxygen) ? l.oxygen.filter(o => o && o.item) : [];
  const am = oxy.find(o => o.from === "am");
  // Meals logged in the Meals tab live in food_entries (each with its protein), the same list protein adds up from
  const meals = Array.isArray(l.food_entries) ? l.food_entries.filter(f => f && typeof f === "object") : [];
  const wname = String(l.workout_name || (l.workout && l.workout !== "My own workout" ? l.workout : "") || "").slice(0, 60);
  return {
    wake: isHM(l.m1) ? l.m1 : "", open: doneAt(l, DAY_OPEN), close: doneAt(l, DAY_CLOSE),
    action: am ? { item: String(am.item).slice(0, 60), at: isHM(am.at) ? am.at : (isHM(l.m2) ? l.m2 : "") } : (l.m2 ? { item: "", at: isHM(l.m2) ? l.m2 : "" } : null),
    meals: meals.length, protein: Number(l.protein) || 0,
    choices: oxy.filter(o => o.from !== "am").map(o => ({ item: String(o.item).slice(0, 60), g: o.g || "", at: isHM(o.at) ? o.at : "" })),
    workout: l.train_done ? { name: wname, at: isHM(l.train_done) ? l.train_done : "" } : null, rest: l.train === "no"
  };
}

function dayBefore(ymd) { const d = new Date(ymd + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() - 1); return d.toISOString().slice(0, 10); }
// Skip Day Zero: today becomes Day 1. The intro videos count as watched (so finishing them can't reset the start), & anything
// logged on Day Zero moves back a day with it, so their set-up stays on Day Zero & today starts clean
async function startOnDay1(db, u) {
  const today = londonToday(), dn = u.start_date ? ymdDiff(u.start_date, today) : 0, now = new Date().toISOString();
  let intro = {}; try { intro = u.intro ? JSON.parse(u.intro) || {} : {}; } catch (e) { intro = {}; }
  for (const k of INTRO_VIDEOS) if (!intro[k]) intro[k] = now;
  const q = [];
  if (dn === 0) q.push(
    db.prepare("UPDATE logs SET date = '~' || date(date, '-1 day') WHERE user_id = ?").bind(u.id),
    db.prepare("UPDATE logs SET date = substr(date, 2) WHERE user_id = ? AND date LIKE '~%'").bind(u.id));
  q.push(db.prepare("UPDATE users SET start_date = ?, intro = ? WHERE id = ?").bind(dayBefore(today), JSON.stringify(intro), u.id));
  await db.batch(q);
}
async function getSettings(db) {
  const row = await db.prepare("SELECT value FROM settings WHERE key = 'weeks'").first();
  const q = await db.prepare("SELECT value FROM settings WHERE key = 'quote'").first();
  const dx = await db.prepare("SELECT value FROM settings WHERE key = 'dox'").first();
  // dox: who gets the full-screen Reset layout. Everyone by default (since 15 Dec 2026);
  // "test" only if the coach has switched it back to test accounts ("testonly" in the settings table)
  let dox = "all"; try { dox = dx && JSON.parse(dx.value).mode === "testonly" ? "test" : "all"; } catch (e) {}
  let weeks = null; try { weeks = row ? JSON.parse(row.value) : null; } catch (e) {}
  if (Array.isArray(weeks)) weeks = weeks.map(w => ({ ...(w || {}), steps: STEPS_TARGET }));
  return { weeks, quote: q ? JSON.parse(q.value) : null, launch: await getLaunch(db), dox };
}
async function extrasFor(db, userId) {
  const q = userId ? " WHERE user_id = ?" : "";
  const bind = st => userId ? st.bind(userId) : st;
  const { results: a } = await bind(db.prepare("SELECT user_id, slot, data, created_at FROM assessments" + q)).all();
  const { results: p } = await bind(db.prepare("SELECT id, user_id, kind, slot, created_at FROM photos" + q + " ORDER BY created_at")).all();
  const assess = {}, photos = {};
  for (const r of a) (assess[r.user_id] = assess[r.user_id] || {})[r.slot] = { ...JSON.parse(r.data), at: r.created_at };
  for (const r of p) (photos[r.user_id] = photos[r.user_id] || []).push({ id: r.id, kind: r.kind, slot: r.slot, at: r.created_at });
  return { assess, photos };
}
async function saveAssessment(db, userId, slot, data) {
  const text = JSON.stringify(data || {});
  if (text.length > 60000) throw new Error("too large");
  await db.prepare("INSERT INTO assessments (user_id, slot, data, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(user_id, slot) DO UPDATE SET data = excluded.data, created_at = excluded.created_at")
    .bind(userId, slot, text, new Date().toISOString()).run();
}
async function logsFor(db, userId) {
  const { results } = await db.prepare("SELECT date, data FROM logs WHERE user_id = ?").bind(userId).all();
  const out = {};
  for (const r of results) out[r.date] = JSON.parse(r.data);
  return out;
}

// ---------- Stripe API, for the coach's discount code tool ----------
// STRIPE_API_KEY = a Stripe restricted key (rk_live_...) with Coupons: Read & Promotion codes: Write, nothing else.
// The API version is pinned, so changes on Stripe's side don't break this.
async function stripeApi(env, method, path, params, version) {
  const key = String(env.STRIPE_API_KEY || "").replace(/[\s"']/g, "");
  if (!key) { const e = new Error("STRIPE_API_KEY isn't set. Add your Stripe restricted key as a secret in the Worker's Settings, Variables and Secrets."); e.status = 500; throw e; }
  const qs = params ? new URLSearchParams(params).toString() : "";
  const headers = { authorization: "Bearer " + key, "stripe-version": version || "2024-06-20" };
  if (method !== "GET") headers["content-type"] = "application/x-www-form-urlencoded";
  const r = await fetch("https://api.stripe.com/v1" + path + (method === "GET" && qs ? "?" + qs : ""), { method, headers, body: method === "GET" ? undefined : qs });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error((d.error && d.error.message) || `Stripe said no (${r.status})`); e.status = r.status; e.code = d.error && d.error.code; throw e; }
  return d;
}
// Codes look like SARAH-7K3Q: the first name (Stripe allows A-Z, 0-9 & dashes only) plus 4 characters
// that are easy to read (no 0/O, 1/I/L), so two Sarahs don't clash & nobody can guess someone else's code
const CODE_CHARS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const codeSuffix = () => [...crypto.getRandomValues(new Uint8Array(4))].map(x => CODE_CHARS[x % CODE_CHARS.length]).join("");
function codeBase(name, email) {
  const clean = s => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toUpperCase().replace(/[^A-Z]/g, "");
  return (clean(String(name || "").trim().split(/\s+/)[0]) || clean(String(email || "").split("@")[0]) || "RESET").slice(0, 12);
}
// 23:59:59 UK time on a date, as a Unix timestamp (UK time is UTC in winter & UTC+1 in summer)
function londonEndOfDay(ymd) {
  const utc = Date.parse(ymd + "T23:59:59Z");
  const hour = Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", hourCycle: "h23" }).format(new Date(utc)));
  return Math.floor((hour === 23 ? utc : utc - 3600000) / 1000);
}

// ---------- reserve now, pay later ----------
// Settings live in the coach view. Prices are in pence. From priceAfterFrom (UK date) the later price applies.
const RESERVE_DEFAULTS = { open: true, date: "2027-01-08", price: 12900, priceAfter: null, priceAfterFrom: "" };
const RESERVE_HOUR = 9; // cards are charged at 9am UK time on the charge date
const INVOICE_VERSION = "2024-10-28.acacia"; // the Stripe API version with scheduled invoice charging
const gbp = p => "£" + ((Number(p) || 0) / 100).toFixed(2).replace(/\.00$/, "");
async function testEmails(db, me) {
  const r = await db.prepare("SELECT value FROM settings WHERE key = 'test_emails'").first();
  try { return JSON.parse(r.value).join(", ") || me.email; } catch (e) { return me.email; }
}
// The dates in the "new start date" email. They've until two days before their card is charged to agree.
async function datesFor(db, charge) {
  const launch = await getLaunch(db) || LAUNCH_DAY;
  return { pay: longDay(charge), onboard: longDay(dayBefore(dayBefore(launch))), day1: longDay(launch), by: longDay(dayBefore(dayBefore(charge))).replace(/ \d{4}$/, "") };
}
const longDay = ymd => new Date(ymd + "T12:00:00Z").toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }).replace(",", "");
async function getReserve(db) {
  const r = await db.prepare("SELECT value FROM settings WHERE key = 'reserve'").first();
  return { ...RESERVE_DEFAULTS, ...(r ? JSON.parse(r.value) : {}) };
}
function reserveNow(s) {
  const today = londonToday();
  return { open: !!s.open && today < s.date, date: s.date, price: s.priceAfterFrom && s.priceAfter && today >= s.priceAfterFrom ? s.priceAfter : s.price };
}
// The UTC time of a whole hour on a UK date (UK time is UTC in winter & UTC+1 in summer)
function londonAt(ymd, hour) {
  const guess = Date.parse(`${ymd}T${String(hour).padStart(2, "0")}:00:00Z`);
  const tz = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", timeZoneName: "shortOffset" }).formatToParts(new Date(guess)).find(x => x.type === "timeZoneName");
  const m = tz && tz.value.match(/GMT([+-]\d+)/);
  return guess - (m ? Number(m[1]) : 0) * 3600000;
}
// A discount code typed on the reserve page: checked against Stripe & earlier reservations
async function reserveCode(env, db, raw, price) {
  const code = String(raw || "").trim().toUpperCase().replace(/\s+/g, "");
  if (!code) return { amount: price, off: 0 };
  if (!/^[A-Z0-9_-]{2,40}$/.test(code)) return { error: "That code isn't right. Check it & try again." };
  let pc;
  try {
    const list = await stripeApi(env, "GET", "/promotion_codes", { code, limit: "5" });
    const all = list.data || [];
    pc = all.find(x => x.active) || null;
    if (!pc) return { error: all.length ? "That code has already been used or has ended." : "That code isn't valid. Check it & try again." };
  } catch (e) { console.error("reserve code check:", e.message); return { error: "Codes can't be checked right now. Try again in a minute, or carry on without one." }; }
  const c = pc.coupon || {};
  if (!c.valid) return { error: "That code has ended." };
  if (pc.expires_at && pc.expires_at * 1000 < Date.now()) return { error: "That code has expired." };
  const used = await db.prepare("SELECT COUNT(*) AS n FROM reservations WHERE promo_id = ? AND status NOT IN ('started', 'cancelled')").bind(pc.id).first();
  if (pc.max_redemptions && (pc.times_redeemed || 0) + ((used && used.n) || 0) >= pc.max_redemptions) return { error: "That code has already been used." };
  let off = 0;
  if (c.percent_off) off = Math.round(price * c.percent_off / 100);
  else if (c.amount_off && String(c.currency || "gbp").toLowerCase() === "gbp") off = c.amount_off;
  else return { error: "That code can't be used here." };
  off = Math.min(off, price);
  return { code: pc.code, promoId: pc.id, singleUse: pc.max_redemptions === 1, off, amount: price - off, label: c.name || "" };
}
// After Stripe's page: make the invoice that charges the saved card on the charge date. Safe to run again.
async function scheduleReservation(env, db, r, setupIntent) {
  const set = (cols, vals) => db.prepare(`UPDATE reservations SET ${cols.map(c => c + " = ?").join(", ")}, updated_at = ? WHERE session_id = ?`).bind(...vals, new Date().toISOString(), r.session_id).run();
  try {
    let pm = r.payment_method, customer = r.customer;
    const si = setupIntent || r.setup_intent;
    if (!pm) {
      const x = await stripeApi(env, "GET", "/setup_intents/" + encodeURIComponent(si));
      pm = typeof x.payment_method === "string" ? x.payment_method : x.payment_method && x.payment_method.id;
      customer = customer || (typeof x.customer === "string" ? x.customer : x.customer && x.customer.id);
      if (!pm || !customer) throw new Error("Stripe didn't return the saved card");
      await set(["payment_method", "customer", "setup_intent"], [pm, customer, si]); Object.assign(r, { payment_method: pm, customer, setup_intent: si });
    }
    let inv = r.invoice_id;
    if (!inv) {
      const a = r.address ? JSON.parse(r.address) : null;
      const cu = { name: r.name, email: r.email, "invoice_settings[default_payment_method]": pm, "metadata[project_reset]": r.gift ? "reserved as a gift" : "reserved" };
      if (a && a.line1) Object.assign(cu, { "shipping[name]": r.name, "shipping[address][line1]": a.line1, "shipping[address][city]": a.city || "", "shipping[address][postal_code]": a.postcode || "", "shipping[address][country]": a.country || "GB" });
      if (a && a.line2) cu["shipping[address][line2]"] = a.line2;
      if (r.gift && r.gift_to) cu["metadata[gift_for]"] = r.gift_to;
      await stripeApi(env, "POST", "/customers/" + encodeURIComponent(customer), cu);
      const x = await stripeApi(env, "POST", "/invoices", {
        customer, collection_method: "charge_automatically", auto_advance: "true", default_payment_method: pm,
        automatically_finalizes_at: String(Math.floor(londonAt(r.charge_date, RESERVE_HOUR) / 1000)),
        pending_invoice_items_behavior: "exclude", currency: "gbp", description: "Project Reset: 21 days. Thank you for reserving your spot.",
        "metadata[kind]": "reserve", "metadata[session]": r.session_id
      }, INVOICE_VERSION);
      inv = x.id; await set(["invoice_id"], [inv]); r.invoice_id = inv;
    }
    if (!r.item_id) {
      const it = await stripeApi(env, "POST", "/invoiceitems", {
        customer, invoice: inv, amount: String(r.amount), currency: "gbp",
        description: r.code ? `Project Reset (code ${r.code}: ${gbp(r.full_amount - r.amount)} off ${gbp(r.full_amount)})` : "Project Reset"
      }, INVOICE_VERSION);
      await set(["item_id"], [it.id]); r.item_id = it.id;
    }
    await set(["status", "error"], ["scheduled", null]); r.status = "scheduled";
    return { ok: true };
  } catch (e) {
    console.error("reservation invoice:", e.message);
    await set(["status", "error"], ["needs_invoice", String(e.message).slice(0, 300)]); r.status = "needs_invoice";
    return { ok: false, error: e.message };
  }
}

// What was paid & which discount was used, for Ellis's new sign-up email. Never stops the webhook: if a lookup fails, it's left out.
async function purchaseDetails(env, db, ses) {
  const td = ses.total_details || {};
  const paid = { total: ses.amount_total, subtotal: ses.amount_subtotal, discount: td.amount_discount || 0, currency: ses.currency };
  const d = (ses.discounts || [])[0] || {};
  const promoId = typeof d.promotion_code === "string" ? d.promotion_code : d.promotion_code && d.promotion_code.id;
  const couponOf = c => c && typeof c === "object" ? (c.name || c.id) : "";
  const promo = { code: d.promotion_code && d.promotion_code.code || "", coupon: couponOf(d.coupon), madeFor: "" };
  if (promoId) {
    try {
      const row = await db.prepare("SELECT code, email FROM promo_codes WHERE stripe_id = ?").bind(promoId).first();
      if (row) { promo.code = promo.code || row.code; promo.madeFor = row.email; }
    } catch (e) { /* not important */ }
    if (env.STRIPE_API_KEY && (!promo.code || !promo.coupon)) {
      try {
        const pc = await stripeApi(env, "GET", "/promotion_codes/" + encodeURIComponent(promoId));
        promo.code = promo.code || pc.code || "";
        promo.coupon = promo.coupon || couponOf(pc.coupon);
      } catch (e) { /* not important */ }
    }
  }
  return { paid, promo: promo.code || promo.coupon ? promo : null };
}

export async function onRequest(context) {
  const { request, env, params, ctx } = context;
  // Send emails after the response, so nobody waits on them
  const later = p => { if (ctx && ctx.waitUntil) ctx.waitUntil(p); else p.catch(() => {}); };
  const origin = new URL(request.url).origin;
  if (!env.DB) return err(500, "The D1 database isn't bound. Check the d1_databases entry in wrangler.jsonc.");
  const db = env.DB;
  await ensureSchema(db);

  const path = "/" + [].concat(params.path || []).join("/");
  const method = request.method;
  // Same-origin only for anything that changes data
  if (method !== "GET") {
    const origin = request.headers.get("origin");
    if (origin && origin !== new URL(request.url).origin) return err(403, "Bad origin");
  }

  try {
    // ---------- public ----------
    if (path === "/status" && method === "GET") {
      const coach = await db.prepare("SELECT id FROM users WHERE role = 'coach' LIMIT 1").first();
      return json({ needsSetup: !coach, inviteOnly: !!env.STRIPE_WEBHOOK_SECRET });
    }

    if (path === "/setup" && method === "POST") {
      const b = await readBody(request);
      if (!env.SETUP_KEY) return err(500, "SETUP_KEY isn't set. Add it as a secret in the Worker's Settings, Variables and Secrets.");
      if (!b.key || !safeEqual(String(b.key), String(env.SETUP_KEY))) return err(403, "That setup key isn't right.");
      const exists = await db.prepare("SELECT id FROM users WHERE role = 'coach' LIMIT 1").first();
      if (exists) return err(409, "The coach account already exists. Log in instead.");
      const email = cleanEmail(b.email);
      if (!validEmail(email)) return err(400, "Enter a valid email.");
      if (String(b.password || "").length < 8) return err(400, "Use a password of at least 8 characters.");
      const { hash, salt } = await hashPassword(String(b.password));
      const id = randomId();
      await db.prepare("INSERT INTO users (id, email, name, role, pw_hash, pw_salt, status, created_at) VALUES (?, ?, ?, 'coach', ?, ?, 'active', ?)")
        .bind(id, email, String(b.name || "Coach").slice(0, 80), hash, salt, new Date().toISOString()).run();
      return json({ ok: true }, 200, { "set-cookie": await startSession(db, id, request) });
    }

    // Stripe: someone has bought Project Reset. Make an invite, email the client their onboarding link and tell Ellis.
    if (path === "/stripe/webhook" && method === "POST") {
      if (!env.STRIPE_WEBHOOK_SECRET) return err(500, "STRIPE_WEBHOOK_SECRET isn't set");
      const raw = await request.text();
      if (!(await verifyStripe(raw, request.headers.get("stripe-signature"), env.STRIPE_WEBHOOK_SECRET))) return err(400, "Bad signature");
      const ev = JSON.parse(raw);
      // Stripe sends every checkout on the account here, so only act on the Project Reset Payment Links
      // (STRIPE_PAYMENT_LINK = their plink_... ids from each Payment Link's page in Stripe, separated by commas,
      // e.g. "plink_aaa,plink_bbb" for a full-price link & an offer link).
      // The reply says what happened, so it shows in Stripe's webhook log.
      const ses = (ev.data && ev.data.object) || {}, cd = ses.customer_details || {};
      // Reserve now, pay later: the card's saved, so schedule the charge, make their invite & send the emails
      if (ev.type === "checkout.session.completed" && ses.mode === "setup" && ses.metadata && ses.metadata.kind === "reserve") {
        const r = await db.prepare("SELECT * FROM reservations WHERE session_id = ?").bind(String(ses.id)).first();
        if (!r) return json({ received: true, action: "ignored: no reservation for this checkout" });
        if (r.status === "cancelled") return json({ received: true, action: "ignored: reservation cancelled" });
        if (!r.customer && ses.customer) { r.customer = typeof ses.customer === "string" ? ses.customer : ses.customer.id; await db.prepare("UPDATE reservations SET customer = ? WHERE session_id = ?").bind(r.customer, r.session_id).run(); }
        // Only one delivery of this event does the first-time work (Stripe can send it twice at once)
        let first = r.status === "started";
        if (first) { const w = await db.prepare("UPDATE reservations SET status = 'needs_invoice', setup_intent = ? WHERE session_id = ? AND status = 'started'").bind(String(ses.setup_intent || ""), r.session_id).run(); if (w && w.meta && w.meta.changes === 0) return json({ received: true, action: "already being set up" }); }
        const already = r.status === "scheduled" || r.status === "paid";
        const sch = already ? { ok: true } : await scheduleReservation(env, db, r, ses.setup_intent);
        if (first) {
          if (r.single_use && r.promo_id) { try { await stripeApi(env, "POST", "/promotion_codes/" + encodeURIComponent(r.promo_id), { active: "false" }); } catch (e) { console.error("promo off:", e.message); } }
          const token = randomId(24);
          await db.prepare("INSERT OR IGNORE INTO invites (token, session_id, email, name, customer, created_at) VALUES (?, ?, ?, ?, ?, ?)").bind(token, r.session_id, r.email, r.name, r.customer || "", new Date().toISOString()).run();
          let madeFor = "";
          if (r.promo_id) { try { const row = await db.prepare("SELECT email FROM promo_codes WHERE stripe_id = ?").bind(r.promo_id).first(); madeFor = row ? row.email : ""; } catch (e) { /* not important */ } }
          const reserve = { amount: r.amount, full: r.full_amount, date: r.charge_date, gift: !!r.gift, giftTo: r.gift_to || "", address: r.address ? JSON.parse(r.address) : null };
          const agreed = !!(await db.prepare("SELECT id FROM agreements WHERE session_id = ? LIMIT 1").bind(r.session_id).first());
          const welcome = await sendEmail(env, r.email, welcomeEmail(origin, { name: r.name, reserve, agreed }));
          await sendEmail(env, await coachEmails(env, db), coachNewSignupEmail(origin, { name: r.name, email: r.email, reserve, invoiceProblem: sch.ok ? "" : sch.error, promo: r.code ? { code: r.code, coupon: "", madeFor } : null, welcomeSent: !!(welcome && welcome.ok) }));
        }
        // If the invoice couldn't be made, a 500 makes Stripe send this again later, which tries again (without more emails)
        return json({ received: true, action: sch.ok ? (already ? "reservation already scheduled" : "reservation scheduled") : "card saved, invoice not made yet: " + sch.error }, sch.ok ? 200 : 500);
      }
      // The invoices that charge reservations: keep their status up to date
      if (ev.type.startsWith("invoice.")) {
        const meta = ses.metadata || {};
        if (meta.kind !== "reserve" || !meta.session) return json({ received: true, action: "ignored: not a reservation invoice" });
        const r = await db.prepare("SELECT * FROM reservations WHERE session_id = ?").bind(String(meta.session)).first();
        if (!r) return json({ received: true, action: "ignored: unknown reservation" });
        const upd = (status, extra = {}) => db.prepare("UPDATE reservations SET status = ?, invoice_url = COALESCE(?, invoice_url), error = ?, updated_at = ? WHERE session_id = ?").bind(status, extra.url || null, extra.error || null, new Date().toISOString(), r.session_id).run();
        const url = ses.hosted_invoice_url || null;
        if (ev.type === "invoice.paid") { await upd("paid", { url }); return json({ received: true, action: "reservation paid" }); }
        if (ev.type === "invoice.payment_failed" || ev.type === "invoice.finalization_failed") {
          const why = (ses.last_finalization_error && ses.last_finalization_error.message) || (ev.type === "invoice.payment_failed" ? "The card payment didn't go through" : "Stripe couldn't finalise the invoice");
          if (r.status === "paid" || r.status === "cancelled") return json({ received: true, action: "ignored: reservation is " + r.status });
          await upd("failed", { url, error: why });
          if (r.status !== "failed") {
            if (url) await sendEmail(env, r.email, reservePaymentFailedEmail(origin, { name: r.name, amount: r.amount, url }));
            await sendEmail(env, await coachEmails(env, db), coachReserveProblemEmail(origin, { name: r.name, email: r.email, amount: r.amount, why, toldThem: !!url }));
          }
          return json({ received: true, action: "reservation payment failed" });
        }
        if (["invoice.voided", "invoice.deleted", "invoice.marked_uncollectible"].includes(ev.type)) {
          if (r.status !== "paid") await upd("cancelled");
          return json({ received: true, action: "reservation cancelled" });
        }
        if (ev.type === "invoice.finalized" && url) { await db.prepare("UPDATE reservations SET invoice_url = ? WHERE session_id = ?").bind(url, r.session_id).run(); return json({ received: true, action: "invoice link saved" }); }
        return json({ received: true, action: "ignored: event " + ev.type });
      }
      if (ev.type !== "checkout.session.completed") return json({ received: true, action: "ignored: event " + ev.type });
      const links = String(env.STRIPE_PAYMENT_LINK || "").split(",").map(s => s.trim()).filter(Boolean);
      if (!links.length) return json({ received: true, action: "ignored: STRIPE_PAYMENT_LINK isn't set" });
      if (!links.includes(ses.payment_link)) return json({ received: true, action: "ignored: payment link " + (ses.payment_link || "none") + " isn't a Project Reset link" });
      const email = cleanEmail(cd.email || ses.customer_email), name = String(cd.name || "").trim().slice(0, 80);
      if (!validEmail(email)) return json({ received: true, action: "ignored: no customer email" });
      let inv = await db.prepare("SELECT * FROM invites WHERE session_id = ?").bind(String(ses.id)).first(), isNew = false;
      if (!inv) {
        const token = randomId(24);
        await db.prepare("INSERT OR IGNORE INTO invites (token, session_id, email, name, customer, created_at) VALUES (?, ?, ?, ?, ?, ?)")
          .bind(token, String(ses.id || token), email, name, String(ses.customer || ""), new Date().toISOString()).run();
        inv = await db.prepare("SELECT * FROM invites WHERE session_id = ?").bind(String(ses.id || token)).first();
        isNew = true;
      }
      // Tie their purchase to the rules & terms they ticked just before paying
      let agreed = false;
      if (/^[a-f0-9]{32}$/.test(String(ses.client_reference_id || ""))) {
        await db.prepare("UPDATE agreements SET session_id = ?, email = ? WHERE id = ? AND session_id IS NULL").bind(inv.session_id, email, String(ses.client_reference_id)).run();
        agreed = !!(await db.prepare("SELECT id FROM agreements WHERE id = ? AND session_id = ?").bind(String(ses.client_reference_id), inv.session_id).first());
      }
      if (inv.used_at) return json({ received: true, action: "already onboarded" });
      // A resent event (from Stripe's dashboard) sends the welcome email again, but only alerts Ellis once
      const welcome = await sendEmail(env, email, welcomeEmail(origin, { name, link: `${origin}/start?invite=${inv.token}`, agreed }));
      const coach = isNew ? await sendEmail(env, await coachEmails(env, db), coachNewSignupEmail(origin, { name, email, ...(await purchaseDetails(env, db, ses)), welcomeSent: !!(welcome && welcome.ok) })) : { skipped: "not new" };
      return json({ received: true, action: isNew ? "invite created" : "invite resent", welcome, coach });
    }

    // ---------- reserve now, pay later (the /reserve page) ----------
    if (path === "/reserve/info" && method === "GET") {
      const now = reserveNow(await getReserve(db));
      const out = { open: now.open, date: now.date, day: longDay(now.date), price: now.price };
      const code = new URL(request.url).searchParams.get("code");
      if (code && now.open) { const c = await reserveCode(env, db, code, now.price); out.code = c.error ? { error: c.error } : { code: c.code, off: c.off, amount: c.amount }; }
      return json(out);
    }
    if (path === "/reserve" && method === "POST") {
      const now = reserveNow(await getReserve(db));
      if (!now.open) return err(410, "Reservations are closed. You can still join at the normal checkout.");
      const b = await readBody(request);
      const name = String(b.name || "").trim().slice(0, 80), email = cleanEmail(b.email), a = b.address || {}, gift = !!b.gift;
      const line = (v, n = 100) => String(v || "").trim().slice(0, n);
      // Only gifts are posted (a card with the app access, in an envelope), so only gifts need an address
      const addr = gift ? { line1: line(a.line1), line2: line(a.line2), city: line(a.city, 60), postcode: line(a.postcode, 12).toUpperCase(), country: "GB" } : null;
      const giftTo = gift ? line(b.giftTo, 60) : "";
      if (!name) return err(400, "Enter your name.");
      if (!validEmail(email)) return err(400, "Enter a valid email.");
      if (gift && (!addr.line1 || !addr.city || !addr.postcode)) return err(400, "Enter the address to post the gift card to.");
      const noAgree = agreeError(b.agree, "buy");
      if (noAgree) return err(400, noAgree);
      const pr = await reserveCode(env, db, b.code, now.price);
      if (pr.error) return err(400, pr.error);
      const day = longDay(now.date);
      const params = {
        mode: "setup", currency: "gbp", customer_creation: "always", customer_email: email, "payment_method_types[0]": "card", locale: "en-GB",
        success_url: `${origin}/thanks?reserved=${now.date}`, cancel_url: `${origin}/reserve`,
        "metadata[app]": "project-reset", "metadata[kind]": "reserve",
        "setup_intent_data[description]": `Project Reset: ${gbp(pr.amount)} on ${day}`, "setup_intent_data[metadata][kind]": "reserve",
        "custom_text[submit][message]": `Nothing is taken today. ${gbp(pr.amount)} will be charged to this card on ${day}.`
      };
      let ses;
      try { ses = await stripeApi(env, "POST", "/checkout/sessions", params); }
      catch (e) {
        console.error("reserve checkout:", e.message);
        try { delete params["custom_text[submit][message]"]; ses = await stripeApi(env, "POST", "/checkout/sessions", params); }
        catch (e2) { console.error("reserve checkout (plain):", e2.message); return err(502, "Card details can't be opened right now. Try again in a few minutes."); }
      }
      await db.prepare("INSERT INTO reservations (session_id, name, email, address, amount, full_amount, code, promo_id, single_use, charge_date, status, consent_at, created_at, gift, gift_to) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'started', ?, ?, ?, ?)")
        .bind(ses.id, name, email, addr ? JSON.stringify(addr) : null, pr.amount, now.price, pr.code || null, pr.promoId || null, pr.singleUse ? 1 : 0, now.date, new Date().toISOString(), new Date().toISOString(), gift ? 1 : 0, giftTo || null).run();
      await saveAgreement(db, { mode: "buy", email, session: ses.id });
      return json({ url: ses.url });
    }
    // People who reserved before these terms were published agree on their own private page (/agree?r=code), before their card is charged
    if (path === "/reserve/agree" && (method === "GET" || method === "POST")) {
      const b = method === "POST" ? await readBody(request) : { code: new URL(request.url).searchParams.get("r") };
      const code = String(b.code || ""), noLink = "This link doesn't work. Check you've opened the whole link from your email, or email support@projectresetglv.co.uk.";
      // The link in a test email: the real page with example details. Nothing is saved or emailed.
      if (code === "test") {
        const s = await getReserve(db), noAgree = method === "POST" && agreeError(b.agree, "buy");
        if (noAgree) return err(400, noAgree);
        const d = await datesFor(db, s.date);
        return json({ test: true, first: "there", amount: s.price, day: d.pay, onboard: d.onboard, day1: d.day1, agreed_at: method === "POST" ? new Date().toISOString() : null });
      }
      const r = /^[a-f0-9]{32}$/.test(code) ? await db.prepare("SELECT * FROM reservations WHERE agree_code = ? AND status != 'started'").bind(code).first() : null;
      if (!r) return err(404, noLink);
      if (r.status === "cancelled") return err(410, "This reservation has been cancelled, so there's nothing to agree to. You won't be charged.");
      const had = await db.prepare("SELECT agreed_at FROM agreements WHERE session_id = ? AND mode = 'buy' ORDER BY agreed_at LIMIT 1").bind(r.session_id).first();
      const launch = await getLaunch(db) || LAUNCH_DAY, first = String(greetName(r) || "").trim().split(/\s+/)[0] || "there";
      const out = { first, amount: r.amount, day: longDay(r.charge_date), onboard: longDay(dayBefore(dayBefore(launch))), day1: longDay(launch), agreed_at: had ? had.agreed_at : null };
      if (method === "GET" || had) return json(out);
      const noAgree = agreeError(b.agree, "buy");
      if (noAgree) return err(400, noAgree);
      await saveAgreement(db, { mode: "buy", email: r.email, session: r.session_id });
      later(sendEmail(env, r.email, agreedEmail(origin, { name: greetName(r), amount: r.amount, day: out.day, onboard: out.onboard, day1: out.day1 })));
      return json({ ...out, agreed_at: new Date().toISOString() });
    }
    // Paying now (or with Klarna) at Stripe's own checkout: they agree first, then go on with a reference that ties the two together
    if (path === "/agree" && method === "POST") {
      const b = await readBody(request);
      const noAgree = agreeError(b.agree, "buy");
      if (noAgree) return err(400, noAgree);
      const id = randomId();
      await saveAgreement(db, { id, mode: "buy" });
      return json({ url: `${CHECKOUT_LINK}?client_reference_id=${id}` });
    }

    // The onboarding form checks its invite link
    if (path === "/invite" && method === "GET") {
      const t = new URL(request.url).searchParams.get("token") || "";
      const inv = /^[a-f0-9]{48}$/.test(t) ? await db.prepare("SELECT i.session_id, i.created_at, i.email, i.name, i.used_at, r.gift, r.gift_to FROM invites i LEFT JOIN reservations r ON r.session_id = i.session_id WHERE i.token = ?").bind(t).first() : null;
      if (!inv) return err(404, "That link isn't right. Use the link in your welcome email.");
      if (inv.used_at) return err(409, "This link has already been used. Log in instead.");
      // A gift is used by someone else, so their own details go in, not the buyer's
      const agree = await agreeModeFor(db, inv);
      if (inv.gift) return json({ email: "", name: inv.gift_to || "", gift: true, agree });
      return json({ email: inv.email, name: inv.name || "", agree });
    }

    if (path === "/signup" && method === "POST") {
      const b = await readBody(request);
      // Once Stripe is connected, only people with an invite (from the welcome email) can sign up
      let invite = null;
      if (env.STRIPE_WEBHOOK_SECRET) {
        const t = String(b.invite || "");
        invite = /^[a-f0-9]{48}$/.test(t) ? await db.prepare("SELECT * FROM invites WHERE token = ?").bind(t).first() : null;
        if (!invite) return err(403, "Join Project Reset first, then use the link in your welcome email.");
        if (invite.used_at) return err(409, "This link has already been used. Log in instead.");
      }
      const email = cleanEmail(b.email);
      const name = String(b.name || "").trim().slice(0, 80);
      if (!name) return err(400, "Enter your name.");
      if (!validEmail(email)) return err(400, "Enter a valid email.");
      if (String(b.password || "").length < 8) return err(400, "Use a password of at least 8 characters.");
      if (!b.consent) return err(400, "Please tick the consent box.");
      const agreeMode = await agreeModeFor(db, invite), noAgree = agreeMode && agreeError(b.agree, agreeMode);
      if (noAgree) return err(400, noAgree);
      const taken = await db.prepare("SELECT id FROM users WHERE email = ?").bind(email).first();
      if (taken) return err(409, "There's already an account with that email. Log in instead.");
      const [username, unErr] = checkUsername(b.username);
      if (unErr) return err(400, unErr);
      if (username && await usernameTaken(db, username)) return err(409, "That username's taken. Try another.");
      const form = { ...(b.form || {}), email, name, consent_at: new Date().toISOString() };
      const { hash, salt } = await hashPassword(String(b.password));
      const id = randomId();
      await db.prepare("INSERT INTO users (id, email, name, role, pw_hash, pw_salt, status, form, created_at, username, prefs) VALUES (?, ?, ?, 'client', ?, ?, 'pending', ?, ?, ?, ?)")
        .bind(id, email, name, hash, salt, JSON.stringify(form).slice(0, 100000), new Date().toISOString(), username, JSON.stringify({ leaderboard: b.leaderboard !== false })).run();
      if (agreeMode) await saveAgreement(db, { mode: agreeMode, email, user: id, session: invite ? invite.session_id : null });
      if (b.assessment && typeof b.assessment === "object") await saveAssessment(db, id, "start", b.assessment);
      if (invite) await db.prepare("UPDATE invites SET used_at = ?, user_id = ? WHERE token = ?").bind(new Date().toISOString(), id, invite.token).run();
      const unlock = unlockAt({ created_at: new Date().toISOString() }, await getLaunch(db));
      later(coachEmails(env, db).then(to => sendEmail(env, to, coachOnboardedEmail(origin, { name, email, at: unlock }))));
      return json({ ok: true }, 200, { "set-cookie": await startSession(db, id, request) });
    }

    if (path === "/login" && method === "POST") {
      const b = await readBody(request);
      const u = await db.prepare("SELECT * FROM users WHERE email = ?").bind(cleanEmail(b.email)).first();
      const { hash } = await hashPassword(String(b.password || ""), u ? u.pw_salt : undefined);
      if (!u || !safeEqual(hash, u.pw_hash)) return err(401, "That email and password don't match.");
      return json({ ok: true }, 200, { "set-cookie": await startSession(db, u.id, request) });
    }

    if (path === "/logout" && method === "POST") {
      const m = (request.headers.get("cookie") || "").match(new RegExp(`(?:^|; )${COOKIE}=([a-f0-9]+)`));
      if (m) await db.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await sha256(m[1])).run();
      return json({ ok: true }, 200, { "set-cookie": clearCookie });
    }

    // ---------- signed in ----------
    let me = await currentUser(db, request);
    if (!me) return err(401, "Not logged in");
    // Their countdown may have just finished: start them now rather than waiting for the next minute
    if (me.role === "client" && me.status === "pending" && me.targets && await unlockDue(env, db, origin, me.id)) me = await currentUser(db, request);

    if (path === "/state" && method === "GET") {
      const settings = await getSettings(db);
      if (me.role === "client") {
        const n = await db.prepare("SELECT text, at FROM notes WHERE client_id = ?").bind(me.id).first();
        const x = await extrasFor(db, me.id);
        // Their numbers stay hidden until the countdown ends
        const mine = publicUser(me);
        if (me.status === "pending") { mine.targets = null; mine.assigned_at = null; mine.unlock_at = new Date(unlockAt(me, settings.launch)).toISOString(); }
        return json({ me: mine, logs: await logsFor(db, me.id), notes: n ? { [me.id]: n } : {}, assess: x.assess, photos: x.photos, settings, today: londonToday(), ai: !!env.ANTHROPIC_API_KEY });
      }
      const { results: users } = await db.prepare("SELECT * FROM users WHERE role = 'client' ORDER BY created_at").all();
      const { results: logRows } = await db.prepare("SELECT user_id, date, data FROM logs").all();
      const { results: noteRows } = await db.prepare("SELECT client_id, text, at FROM notes").all();
      const logs = {}, notes = {};
      for (const r of logRows) (logs[r.user_id] = logs[r.user_id] || {})[r.date] = JSON.parse(r.data);
      for (const r of noteRows) notes[r.client_id] = { text: r.text, at: r.at };
      const x = await extrasFor(db);
      return json({ me: publicUser(me), clients: users.map(u => u.status === "pending" ? { ...publicUser(u), unlock_at: new Date(unlockAt(u, settings.launch)).toISOString() } : publicUser(u)), logs, notes, assess: x.assess, photos: x.photos, settings, today: londonToday() });
    }

    if (path === "/password" && method === "POST") {
      const b = await readBody(request);
      const { hash: cur } = await hashPassword(String(b.current || ""), me.pw_salt);
      if (!safeEqual(cur, me.pw_hash)) return err(403, "Your current password isn't right.");
      if (String(b.password || "").length < 8) return err(400, "Use a password of at least 8 characters.");
      const { hash, salt } = await hashPassword(String(b.password));
      await db.prepare("UPDATE users SET pw_hash = ?, pw_salt = ? WHERE id = ?").bind(hash, salt, me.id).run();
      return json({ ok: true });
    }

    // Clients save their own day logs. Notes the client can see are in /state.
    const logM = path.match(/^\/logs\/(\d{4}-\d{2}-\d{2})$/);
    if (logM && method === "PUT") {
      if (me.role !== "client") return err(403, "Only clients save day logs.");
      if (me.status !== "active") return err(403, "Your targets haven't been set yet.");
      const b = await readBody(request);
      if (!b || typeof b.data !== "object" || Array.isArray(b.data)) return err(400, "Bad log");
      const data = JSON.stringify(b.data);
      if (data.length > 60000) return err(413, "That day's log is too large.");
      await db.prepare("INSERT INTO logs (user_id, date, data, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(user_id, date) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at")
        .bind(me.id, logM[1], data, new Date().toISOString()).run();
      return json({ ok: true });
    }

    // Photos: a client adds their own (one per kind per check-in, a new one replaces the old); the client and coaches can view them
    if (path === "/photos" && method === "POST") {
      if (me.role !== "client") return err(403, "Only clients add photos.");
      const b = await readBody(request, 2200000);
      if (!PHOTO_KINDS.includes(b.kind) || !SLOTS.includes(b.slot)) return err(400, "Bad photo");
      const m = String(b.data || "").match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
      if (!m) return err(400, "That photo couldn't be read. Try a JPG or PNG.");
      if (m[2].length > 1900000) return err(413, "That photo is too large. Try a smaller one.");
      const id = randomId();
      await db.batch([
        db.prepare("DELETE FROM photos WHERE user_id = ? AND kind = ? AND slot = ?").bind(me.id, b.kind, b.slot),
        db.prepare("INSERT INTO photos (id, user_id, kind, slot, mime, data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").bind(id, me.id, b.kind, b.slot, m[1], m[2], new Date().toISOString())
      ]);
      return json({ ok: true, id });
    }
    const phM = path.match(/^\/photos\/([a-f0-9]{32})$/);
    if (phM && method === "GET") {
      const ph = await db.prepare("SELECT user_id, mime, data FROM photos WHERE id = ?").bind(phM[1]).first();
      if (!ph || (me.role !== "coach" && ph.user_id !== me.id)) return err(404, "Not found");
      const bytes = Uint8Array.from(atob(ph.data), c => c.charCodeAt(0));
      return new Response(bytes, { headers: { "content-type": ph.mime, "cache-control": "private, max-age=86400" } });
    }

    // Assessments: before starting (with the onboarding form, or later while waiting), then the Day 7, 14 and 21 check-ins
    const asM = path.match(/^\/assessments\/(start|d7|d14|d21)$/);
    if (asM && method === "PUT") {
      if (me.role !== "client") return err(403, "Only clients fill in check-ins.");
      if (asM[1] !== "start" && me.status !== "active") return err(403, "Your programme hasn't started yet.");
      const b = await readBody(request);
      if (!b || typeof b.data !== "object" || Array.isArray(b.data)) return err(400, "Bad check-in");
      await saveAssessment(db, me.id, asM[1], b.data);
      return json({ ok: true });
    }

    // Test accounts only: move a day forward (shifts their logs back a day, so today becomes the next day) or start again
    if (path === "/test/nextday" && method === "POST") {
      if (me.role !== "client" || !me.test) return err(403, "Only test accounts can do this.");
      await db.batch([
        db.prepare("UPDATE logs SET date = '~' || date(date, '-1 day') WHERE user_id = ?").bind(me.id),
        db.prepare("UPDATE logs SET date = substr(date, 2) WHERE user_id = ? AND date LIKE '~%'").bind(me.id),
        db.prepare("UPDATE users SET start_date = date(start_date, '-1 day') WHERE id = ?").bind(me.id)
      ]);
      return json({ ok: true });
    }
    if (path === "/test/restart" && method === "POST") {
      if (me.role !== "client" || !me.test) return err(403, "Only test accounts can do this.");
      await db.batch([
        db.prepare("DELETE FROM logs WHERE user_id = ?").bind(me.id),
        db.prepare("DELETE FROM assessments WHERE user_id = ? AND slot != 'start'").bind(me.id),
        db.prepare("DELETE FROM photos WHERE user_id = ? AND slot != 'start'").bind(me.id),
        db.prepare("UPDATE users SET start_date = ? WHERE id = ?").bind(londonToday(), me.id)
      ]);
      return json({ ok: true });
    }

    // The client's own food settings: foods they never eat (hidden from their picker and shopping list) and their saved meal plans
    // ---------- leaderboard profile ----------
    // The client's own username & picture. Send username ("" clears it) &/or avatar (a data URL, or null to remove it).
    if (path === "/profile" && method === "POST") {
      if (me.role !== "client") return err(403, "Only members have a leaderboard profile.");
      const b = await readBody(request, 400000);
      const out = {};
      if ("username" in b) {
        const [u, e] = checkUsername(b.username);
        if (e) return err(400, e);
        if (u && await usernameTaken(db, u, me.id)) return err(409, "That username's taken. Try another.");
        try { await db.prepare("UPDATE users SET username = ? WHERE id = ?").bind(u, me.id).run(); }
        catch (x) { return err(409, "That username's taken. Try another."); }
        out.username = u;
      }
      if ("avatar" in b) {
        try { out.avatar = await setAvatar(db, me.id, b.avatar === null ? null : b.avatar); } catch (x) { return err(400, x.message); }
      }
      return json({ ok: true, ...out });
    }
    // The coach can clear a member's username &/or picture (for anything that isn't OK)
    if (path === "/profile/clear" && method === "POST") {
      if (me.role !== "coach") return err(403, "Coach only");
      const b = await readBody(request);
      const u = await db.prepare("SELECT id FROM users WHERE id = ? AND role = 'client'").bind(String(b.id || "")).first();
      if (!u) return err(404, "No such member");
      if (b.what === "username" || b.what === "both") await db.prepare("UPDATE users SET username = NULL WHERE id = ?").bind(u.id).run();
      if (b.what === "avatar" || b.what === "both") await setAvatar(db, u.id, null);
      return json({ ok: true });
    }
    // A leaderboard picture: for its owner, the coach & members who can see that person on the leaderboard (only once they've joined it)
    const avM = path.match(/^\/avatar\/([a-f0-9]{32})$/);
    if (avM && method === "GET") {
      const a = await db.prepare("SELECT a.mime, a.data, u.id AS uid, u.status, u.test, u.prefs FROM avatars a JOIN users u ON u.id = a.user_id WHERE a.id = ?").bind(avM[1]).first();
      let ok = !!a && (me.role === "coach" || a.uid === me.id);
      if (a && !ok && me.status === "active" && a.status === "active" && !!a.test === !!me.test) { const p = a.prefs ? JSON.parse(a.prefs) : {}; ok = p.leaderboard === true; }
      if (a && !ok && me.role === "client") ok = !!(await db.prepare("SELECT 1 AS x FROM team_members a JOIN team_members b ON a.team_id = b.team_id WHERE a.user_id = ? AND b.user_id = ?").bind(me.id, a.uid).first());
      if (!ok) return err(404, "Not found");
      const bytes = Uint8Array.from(atob(a.data), c => c.charCodeAt(0));
      return new Response(bytes, { headers: { "content-type": a.mime, "cache-control": "private, max-age=604800, immutable" } });
    }

    // ---------- community & leaderboard ----------
    // Community score: what everyone on Day 1 to 21 has done together (steps, meals logged, water, protein, workouts,
    // full days & goals hit), today, this week (Mon to Sun) & so far. Everyone counts, anonymously.
    // Leaderboard: optional. Only members who've joined it (prefs.leaderboard === true) are shown to others, each against
    // their OWN targets, by username & picture or first name & initial. A member who hasn't joined still sees their own row.
    // Test accounts only see, & are only counted with, other test accounts. The coach sees everyone, & real members' totals.
    // Everyone the viewer has blocked or been blocked by
    const blockedWith = async () => {
      const { results } = await db.prepare("SELECT blocker_id, blocked_id FROM blocks WHERE blocker_id = ? OR blocked_id = ?").bind(me.id, me.id).all();
      return new Set(results.map(r => r.blocker_id === me.id ? r.blocked_id : r.blocker_id));
    };
    if (path === "/leaderboard" && method === "GET") {
      if (me.role === "client" && me.status !== "active") return err(403, "The community opens once your targets are set.");
      const today = londonToday(), askDate = new URL(request.url).searchParams.get("date");
      const monday = ymdAdd(today, -((new Date(today + "T12:00:00Z").getUTCDay() + 6) % 7));
      const week = Array.from({ length: 7 }, (_, i) => ymdAdd(monday, i));
      const coach = me.role === "coach", viewerTest = !!me.test;
      const { results: users } = await db.prepare("SELECT id, name, username, avatar, start_date, targets, prefs, test FROM users WHERE role = 'client' AND status = 'active' AND start_date IS NOT NULL").all();
      const n = v => Number(v) || 0;
      // Everyone in the viewer's group who's on Day 1 to 21 today, with targets set
      const members = [];
      for (const u of users) {
        if (!coach && !!u.test !== viewerTest) continue;
        const t = targetsOf(u), dn = ymdDiff(u.start_date, today); // Day 1 is the day after start_date (Day Zero)
        if (!t || dn < 1 || dn > 21) continue;
        const p = u.prefs ? JSON.parse(u.prefs) : {};
        members.push({ ...u, t, dn, joined: p.leaderboard === true });
      }
      const first = members.reduce((a, u) => { const d1 = ymdAdd(u.start_date, 1); return d1 < a ? d1 : a; }, monday);
      // The day the community page is showing: today unless another programme day is asked for
      const day = /^\d{4}-\d{2}-\d{2}$/.test(askDate || "") && askDate >= first && askDate <= today ? askDate : today;
      const ids = members.map(u => u.id), logs = {};
      if (ids.length) {
        const { results: rows } = await db.prepare(`SELECT user_id, date, data FROM logs WHERE date >= ? AND date <= ? AND user_id IN (${ids.map(() => "?").join(",")})`).bind(first, today, ...ids).all();
        for (const r of rows) { try { (logs[r.user_id] = logs[r.user_id] || {})[r.date] = JSON.parse(r.data); } catch (e) { /* skip a bad row */ } }
      }
      const logOf = (u, d) => (logs[u.id] || {})[d] || {};
      const inProg = (u, d) => { const x = ymdDiff(u.start_date, d); return d <= today && x >= 1 && x <= 21; };
      const hitsOf = (u, l) => ["steps", "protein", "water"].filter(k => n(u.t[k]) > 0 && n(l[k]) >= n(u.t[k]));
      const OPEN = DAY_OPEN, CLOSE = DAY_CLOSE;
      // Adds up one group's numbers over some dates
      const tally = (group, dates) => {
        const o = { members: 0, logged: 0, steps: 0, water: 0, protein: 0, meals: 0, workouts: 0, fullDays: 0, goals: 0, possible: 0,
          opened: 0, actions: 0, closed: 0, choices: 0, target: { steps: 0, water: 0, protein: 0 } };
        for (const u of group) {
          let any = false, inAny = false;
          for (const d of dates) {
            if (!inProg(u, d)) continue;
            const l = logOf(u, d), g = dayGlance(l);
            inAny = true;
            o.possible += 3;
            o.target.steps += n(u.t.steps); o.target.water += n(u.t.water); o.target.protein += n(u.t.protein);
            if (g.open) o.opened++;
            if (g.action) o.actions++;
            if (g.close) o.closed++;
            o.choices += g.choices.length;
            o.steps += n(l.steps); o.water += n(l.water); o.protein += n(l.protein);
            const meals = g.meals;
            o.meals += meals;
            if (l.train_done) o.workouts++;
            if (OPEN.every(k => l[k]) && CLOSE.every(k => l[k])) o.fullDays++;
            o.goals += hitsOf(u, l).length;
            if (n(l.steps) || n(l.water) || n(l.protein) || meals || OPEN.some(k => l[k])) any = true;
          }
          if (any) o.logged++;
          if (inAny) o.members++;
        }
        o.water = Math.round(o.water * 10) / 10;
        return o;
      };
      // The community: the coach's totals leave test accounts out
      const counted = coach ? members.filter(u => !u.test) : members;
      const sofar = Array.from({ length: Math.max(0, ymdDiff(first, today)) + 1 }, (_, i) => ymdAdd(first, i));
      const community = { date: day, day: tally(counted, [day]), today: tally(counted, [today]), week: tally(counted, week), sofar: tally(counted, sofar),
        // the days the page can show, newest first (Day numbers are the viewer's own)
        dates: sofar.slice().reverse().slice(0, 21).map(d => ({ date: d, day: coach ? null : (() => { const x = ymdDiff(me.start_date, d); return x >= 1 && x <= 21 ? x : null; })() })),
        viewerDay: coach ? null : ymdDiff(me.start_date, today) };
      // The leaderboard: members who've joined (the coach sees everyone), plus the viewer's own row. Nobody blocked either way.
      const blockedSet = coach ? new Set() : await blockedWith();
      const people = [];
      for (const u of members) {
        if (!coach && !u.joined && u.id !== me.id) continue;
        if (blockedSet.has(u.id)) continue;
        const now = logOf(u, today), nowHit = hitsOf(u, now);
        const days = week.map(d => inProg(u, d) ? hitsOf(u, logOf(u, d)).length : null);
        people.push({
          name: coach ? u.name : (u.username || shortName(u.name)), username: coach || u.id === me.id ? u.username || null : undefined, avatar: u.avatar || null,
          id: coach || u.joined || u.id === me.id ? u.id : undefined, you: u.id === me.id, hidden: (coach || u.id === me.id) ? !u.joined : undefined, test: coach ? !!u.test : undefined, day: u.dn,
          today: { steps: n(now.steps), protein: n(now.protein), water: n(now.water), targets: { steps: n(u.t.steps), protein: n(u.t.protein), water: n(u.t.water) }, hit: nowHit },
          week: { days, goals: days.reduce((a, b) => a + (b || 0), 0), possible: days.filter(b => b !== null).length * 3, perfect: days.filter(b => b === 3).length }
        });
      }
      // The leaderboard's own totals: real members on it (the coach's: every real member)
      const all = people.filter(p => coach ? !p.test : !p.hidden);
      const count = k => all.filter(p => p.today.hit.includes(k)).length;
      return json({
        today, week, people, community, joined: coach ? null : !!(members.find(u => u.id === me.id) || {}).joined,
        summary: { people: all.length, steps: count("steps"), protein: count("protein"), water: count("water"), all: all.filter(p => p.today.hit.length === 3).length,
          weekGoals: all.reduce((a, p) => a + p.week.goals, 0), weekPossible: all.reduce((a, p) => a + p.week.possible, 0), weekPerfect: all.reduce((a, p) => a + p.week.perfect, 0) }
      });
    }

    // ---------- member profiles (members who've joined the leaderboard) & respect ----------
    const memM = path.match(/^\/member\/([a-f0-9]{32})$/);
    const canSee = async id => {
      const u = await db.prepare("SELECT id, name, username, avatar, start_date, targets, prefs, test, status FROM users WHERE id = ? AND role = 'client'").bind(id).first();
      if (!u || u.status !== "active" || !u.start_date) return null;
      const p = u.prefs ? JSON.parse(u.prefs) : {};
      u.joined = p.leaderboard === true;
      if (me.role === "coach" || u.id === me.id) return u;
      if (me.role !== "client" || me.status !== "active" || !!me.test !== !!u.test || !u.joined) return null;
      if ((await blockedWith()).has(u.id)) return null;
      return u;
    };
    if (memM && method === "GET") {
      const u = await canSee(memM[1]);
      if (!u) return err(404, "That member's profile isn't available. They may have left the leaderboard.");
      const today = londonToday(), first = ymdAdd(u.start_date, 1), dn = ymdDiff(u.start_date, today);
      const ask = new URL(request.url).searchParams.get("date") || today;
      const date = /^\d{4}-\d{2}-\d{2}$/.test(ask) && ask >= first && ask <= today ? ask : today;
      const row = await db.prepare("SELECT data FROM logs WHERE user_id = ? AND date = ?").bind(u.id, date).first();
      let l = {}; try { l = row ? JSON.parse(row.data) : {}; } catch (e) { /* a bad row */ }
      const t = targetsOf(u) || {}, n = v => Number(v) || 0;
      const rc = await db.prepare("SELECT COUNT(*) AS c FROM respects WHERE to_id = ?").bind(u.id).first();
      const given = await db.prepare("SELECT 1 AS x FROM respects WHERE from_id = ? AND to_id = ? AND date = ?").bind(me.id, u.id, today).first();
      const days = Math.max(0, Math.min(ymdDiff(first, today), 20)) + 1;
      return json({
        id: u.id, you: u.id === me.id, name: me.role === "coach" ? u.name : (u.username || shortName(u.name)), avatar: u.avatar || null, joined: u.joined,
        day: dn, date, dayOf: ymdDiff(u.start_date, date),
        dates: Array.from({ length: days }, (_, i) => { const d = ymdAdd(today, -i); return { date: d, day: ymdDiff(u.start_date, d) }; }).filter(x => x.day >= 1),
        targets: { steps: n(t.steps), protein: n(t.protein), water: n(t.water) },
        log: { steps: n(l.steps), protein: n(l.protein), water: n(l.water), ...dayGlance(l) },
        respect: { count: (rc && rc.c) || 0, given: !!given }
      });
    }
    // ---------- teams ----------
    // Your teams (the coach: every team), make one, or join one with its code
    if (path === "/teams" && method === "GET") {
      const q = me.role === "coach"
        ? db.prepare("SELECT t.id, t.name, t.admin_id, t.test, t.code, (SELECT COUNT(*) FROM team_members m WHERE m.team_id = t.id) AS n FROM teams t ORDER BY t.created_at DESC")
        : db.prepare("SELECT t.id, t.name, t.admin_id, t.test, t.code, (SELECT COUNT(*) FROM team_members m WHERE m.team_id = t.id) AS n FROM teams t JOIN team_members me ON me.team_id = t.id AND me.user_id = ? ORDER BY me.joined_at").bind(me.id);
      const { results } = await q.all();
      return json({ ok: true, teams: results.map(t => ({ id: t.id, name: t.name, members: t.n, admin: t.admin_id === me.id, code: t.admin_id === me.id || me.role === "coach" ? t.code : undefined, test: me.role === "coach" ? !!t.test : undefined })) });
    }
    const clientOk = () => me.role === "client" && me.status === "active";
    if (path === "/teams" && method === "POST") {
      if (!clientOk()) return err(403, "Teams open once your targets are set.");
      const b = await readBody(request), name = teamName(b.name);
      if (name.length < 2) return err(400, "Give your team a name (2 to 40 characters).");
      const mine = await db.prepare("SELECT COUNT(*) AS c FROM team_members WHERE user_id = ?").bind(me.id).first();
      if (((mine && mine.c) || 0) >= TEAMS_EACH) return err(400, `You can be in up to ${TEAMS_EACH} teams. Leave one to make another.`);
      const id = randomId(), now = new Date().toISOString();
      for (let i = 0; i < 6; i++) {
        const code = teamCode();
        try {
          await db.batch([db.prepare("INSERT INTO teams (id, name, code, admin_id, test, created_at) VALUES (?, ?, ?, ?, ?, ?)").bind(id, name, code, me.id, me.test ? 1 : 0, now),
            db.prepare("INSERT INTO team_members (team_id, user_id, joined_at) VALUES (?, ?, ?)").bind(id, me.id, now)]);
          return json({ ok: true, team: { id, name, code, members: 1, admin: true } });
        } catch (e) { /* that code's taken: try another */ }
      }
      return err(500, "Couldn't make the team. Try again.");
    }
    if (path === "/teams/join" && method === "POST") {
      if (!clientOk()) return err(403, "Teams open once your targets are set.");
      const b = await readBody(request), code = String(b.code || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
      const t = code ? await db.prepare("SELECT id, name, test FROM teams WHERE code = ?").bind(code).first() : null;
      if (!t || !!t.test !== !!me.test) return err(404, "No team has that code. Check it with whoever sent it.");
      const had = await db.prepare("SELECT 1 AS x FROM team_members WHERE team_id = ? AND user_id = ?").bind(t.id, me.id).first();
      if (had) return json({ ok: true, team: { id: t.id, name: t.name }, already: true });
      const mine = await db.prepare("SELECT COUNT(*) AS c FROM team_members WHERE user_id = ?").bind(me.id).first();
      if (((mine && mine.c) || 0) >= TEAMS_EACH) return err(400, `You can be in up to ${TEAMS_EACH} teams. Leave one to join another.`);
      const size = await db.prepare("SELECT COUNT(*) AS c FROM team_members WHERE team_id = ?").bind(t.id).first();
      if (((size && size.c) || 0) >= TEAM_MAX) return err(400, `That team's full (${TEAM_MAX} members).`);
      await db.prepare("INSERT INTO team_members (team_id, user_id, joined_at) VALUES (?, ?, ?)").bind(t.id, me.id, new Date().toISOString()).run();
      return json({ ok: true, team: { id: t.id, name: t.name } });
    }
    // One team: its leaderboard (every member, ranked against their own targets) & what its admin can change
    const teamM = path.match(/^\/teams\/([a-f0-9]{32})(?:\/(remove|admin|leave))?$/);
    if (teamM) {
      const t = await db.prepare("SELECT * FROM teams WHERE id = ?").bind(teamM[1]).first();
      const inIt = t && me.role === "client" ? await db.prepare("SELECT 1 AS x FROM team_members WHERE team_id = ? AND user_id = ?").bind(t.id, me.id).first() : null;
      if (!t || (me.role !== "coach" && !inIt)) return err(404, "That team isn't there any more, or you're not in it.");
      const isAdmin = t.admin_id === me.id, act = teamM[2];
      const memberIds = async () => (await db.prepare("SELECT user_id FROM team_members WHERE team_id = ? ORDER BY joined_at").bind(t.id).all()).results.map(r => r.user_id);
      if (method === "GET" && !act) {
        const ids = await memberIds(), today = londonToday(), coach = me.role === "coach", n = v => Number(v) || 0;
        const monday = ymdAdd(today, -((new Date(today + "T12:00:00Z").getUTCDay() + 6) % 7)), week = Array.from({ length: 7 }, (_, i) => ymdAdd(monday, i));
        const users = ids.length ? (await db.prepare(`SELECT id, name, username, avatar, start_date, targets, prefs, status FROM users WHERE id IN (${ids.map(() => "?").join(",")})`).bind(...ids).all()).results : [];
        const logs = {};
        if (users.length) {
          const { results: rows } = await db.prepare(`SELECT user_id, date, data FROM logs WHERE date >= ? AND date <= ? AND user_id IN (${ids.map(() => "?").join(",")})`).bind(monday, today, ...ids).all();
          for (const r of rows) { try { (logs[r.user_id] = logs[r.user_id] || {})[r.date] = JSON.parse(r.data); } catch (e) { /* skip */ } }
        }
        const people = users.map(u => {
          const tg = targetsOf(u) || {}, p = u.prefs ? JSON.parse(u.prefs) : {}, dn = u.start_date ? ymdDiff(u.start_date, today) : null;
          const inProg = d => { const x = u.start_date ? ymdDiff(u.start_date, d) : 0; return d <= today && x >= 1 && x <= 21; };
          const hits = l => ["steps", "protein", "water"].filter(k => n(tg[k]) > 0 && n(l[k]) >= n(tg[k]));
          const now = (logs[u.id] || {})[today] || {}, days = week.map(d => inProg(d) ? hits((logs[u.id] || {})[d] || {}).length : null);
          const on = u.status === "active" && dn >= 1 && dn <= 21;
          return { name: coach ? u.name : (u.username || shortName(u.name)), avatar: u.avatar || null, you: u.id === me.id, uid: isAdmin || coach ? u.id : undefined,
            id: !coach && u.id !== me.id && p.leaderboard === true ? u.id : undefined, admin: u.id === t.admin_id, day: dn, off: on ? undefined : (dn !== null && dn > 21 ? "Finished" : "Not started yet"),
            today: { steps: n(now.steps), protein: n(now.protein), water: n(now.water), targets: { steps: n(tg.steps), protein: n(tg.protein), water: n(tg.water) }, hit: on ? hits(now) : [] },
            week: { days, goals: days.reduce((a, b) => a + (b || 0), 0), possible: days.filter(b => b !== null).length * 3, perfect: days.filter(b => b === 3).length } };
        });
        const all = people.filter(p => !p.off), count = k => all.filter(p => p.today.hit.includes(k)).length;
        return json({ ok: true, team: { id: t.id, name: t.name, admin: isAdmin, code: isAdmin || coach ? t.code : undefined, members: people.length, max: TEAM_MAX }, today, week, people, joined: true,
          summary: { people: all.length, steps: count("steps"), protein: count("protein"), water: count("water"), all: all.filter(p => p.today.hit.length === 3).length,
            weekGoals: all.reduce((a, p) => a + p.week.goals, 0), weekPossible: all.reduce((a, p) => a + p.week.possible, 0), weekPerfect: all.reduce((a, p) => a + p.week.perfect, 0) } });
      }
      if (method === "POST" && !act) {
        if (!isAdmin) return err(403, "Only the team's admin can change it.");
        const b = await readBody(request);
        if ("name" in b) { const name = teamName(b.name); if (name.length < 2) return err(400, "Give your team a name (2 to 40 characters)."); await db.prepare("UPDATE teams SET name = ? WHERE id = ?").bind(name, t.id).run(); }
        if (b.newCode) { for (let i = 0; i < 6; i++) { try { await db.prepare("UPDATE teams SET code = ? WHERE id = ?").bind(teamCode(), t.id).run(); break; } catch (e) { /* taken */ } } }
        return json({ ok: true });
      }
      if (method === "POST" && (act === "remove" || act === "admin")) {
        if (!isAdmin) return err(403, "Only the team's admin can do that.");
        const b = await readBody(request), uid = String(b.userId || "");
        if (uid === me.id) return err(400, act === "remove" ? "To leave your own team, use Leave team." : "You're already the admin.");
        const there = await db.prepare("SELECT 1 AS x FROM team_members WHERE team_id = ? AND user_id = ?").bind(t.id, uid).first();
        if (!there) return err(404, "They're not in this team.");
        if (act === "remove") await db.prepare("DELETE FROM team_members WHERE team_id = ? AND user_id = ?").bind(t.id, uid).run();
        else await db.prepare("UPDATE teams SET admin_id = ? WHERE id = ?").bind(uid, t.id).run();
        return json({ ok: true });
      }
      if (method === "POST" && act === "leave") {
        if (me.role !== "client") return err(400, "Only members leave teams.");
        await db.prepare("DELETE FROM team_members WHERE team_id = ? AND user_id = ?").bind(t.id, me.id).run();
        const rest = await memberIds();
        if (!rest.length) await db.prepare("DELETE FROM teams WHERE id = ?").bind(t.id).run();
        else if (isAdmin) await db.prepare("UPDATE teams SET admin_id = ? WHERE id = ?").bind(rest[0], t.id).run(); // the longest-standing member takes over
        return json({ ok: true, deleted: !rest.length });
      }
      if (method === "DELETE" && !act) {
        if (!isAdmin && me.role !== "coach") return err(403, "Only the team's admin can delete it.");
        await db.batch([db.prepare("DELETE FROM team_members WHERE team_id = ?").bind(t.id), db.prepare("DELETE FROM teams WHERE id = ?").bind(t.id)]);
        return json({ ok: true });
      }
      return err(405, "Not allowed");
    }
    if (path === "/respect" && method === "POST") {
      const b = await readBody(request);
      const u = await canSee(String(b.id || ""));
      if (!u || !u.joined) return err(404, "That member isn't on the leaderboard.");
      if (u.id === me.id) return err(400, "You can't give yourself respect, but nice try.");
      const today = londonToday();
      const had = await db.prepare("SELECT 1 AS x FROM respects WHERE from_id = ? AND to_id = ? AND date = ?").bind(me.id, u.id, today).first();
      if (had) await db.prepare("DELETE FROM respects WHERE from_id = ? AND to_id = ? AND date = ?").bind(me.id, u.id, today).run();
      else await db.prepare("INSERT INTO respects (from_id, to_id, date, created_at) VALUES (?, ?, ?, ?)").bind(me.id, u.id, today, new Date().toISOString()).run();
      const rc = await db.prepare("SELECT COUNT(*) AS c FROM respects WHERE to_id = ?").bind(u.id).first();
      return json({ ok: true, given: !had, count: (rc && rc.c) || 0 });
    }

    // ---------- the community board ----------
    const boardOk = () => me.role === "coach" || (me.role === "client" && me.status === "active");
    const bM = path.match(/^\/board(?:\/([a-f0-9]{32}))?(?:\/(comments|pin))?$/), bcM = path.match(/^\/board\/comments\/([a-f0-9]{32})$/), bbM = path.match(/^\/board\/block\/([a-f0-9]{32})$/);
    if ((bM || bcM || bbM || path === "/board/report" || path === "/board/block" || path === "/board/review") && !boardOk()) return err(403, "The board opens once your targets are set.");
    const isCoach = me.role === "coach";
    const ldate = iso => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(iso));
    // How an author shows: the coach sees real names; members see usernames or "First L."
    const byOf = (r, at) => {
      const coachAuthor = r.u_role === "coach";
      let joined = false; try { joined = JSON.parse(r.u_prefs || "{}").leaderboard === true; } catch (e) { /* bad prefs */ }
      const dn = !coachAuthor && r.u_start ? ymdDiff(r.u_start, ldate(at)) : null;
      return { name: coachAuthor ? shortName(r.u_name) : isCoach ? r.u_name : (r.u_username || shortName(r.u_name)), avatar: r.u_avatar || null, coach: coachAuthor,
        you: r.user_id === me.id, day: dn !== null && dn >= 0 && dn <= 21 ? dn : null, member: !isCoach && joined && !coachAuthor && r.user_id !== me.id ? r.user_id : undefined, test: isCoach && !coachAuthor ? !!r.u_test : undefined };
    };
    const U = "u.name AS u_name, u.username AS u_username, u.avatar AS u_avatar, u.role AS u_role, u.start_date AS u_start, u.prefs AS u_prefs, u.test AS u_test";
    // A post the viewer may see (& comment on): not removed, their group's or the coach's, & nobody blocked either way
    const seePost = async id => {
      const p = await db.prepare(`SELECT p.*, ${U} FROM posts p JOIN users u ON u.id = p.user_id WHERE p.id = ? AND p.removed_at IS NULL`).bind(id).first();
      if (!p) return null;
      if (isCoach) return p;
      if (p.u_role !== "coach" && !!p.test !== !!me.test) return null;
      if ((await blockedWith()).has(p.user_id)) return null;
      return p;
    };
    const held = async (kind, id) => { const r = await db.prepare("SELECT COUNT(*) AS c FROM reports WHERE kind = ? AND item_id = ? AND resolved_at IS NULL").bind(kind, id).first(); return ((r && r.c) || 0) >= HOLD_AT; };
    if (path === "/board" && method === "GET") {
      const before = new URL(request.url).searchParams.get("before") || "9999";
      const hide = isCoach ? new Set() : await blockedWith();
      const { results: mineRep } = isCoach ? { results: [] } : await db.prepare("SELECT kind, item_id FROM reports WHERE reporter_id = ?").bind(me.id).all();
      const reported = new Set(mineRep.map(r => r.kind + ":" + r.item_id));
      const { results: hr } = await db.prepare("SELECT kind, item_id, COUNT(*) AS c FROM reports WHERE resolved_at IS NULL GROUP BY kind, item_id").all();
      const open = new Map(hr.map(r => [r.kind + ":" + r.item_id, r.c]));
      const isHeld = k => (open.get(k) || 0) >= HOLD_AT;
      const groupOk = "(? = 1 OR p.test = ? OR u.role = 'coach')", gb = [isCoach ? 1 : 0, me.test ? 1 : 0];
      const visible = r => !hide.has(r.user_id) && !reported.has("post:" + r.id) && (isCoach || !isHeld("post:" + r.id) || r.user_id === me.id);
      // Pinned posts first (only on the first page), then the newest
      const pins = before === "9999" ? (await db.prepare(`SELECT p.*, ${U} FROM posts p JOIN users u ON u.id = p.user_id WHERE p.removed_at IS NULL AND p.pinned = 1 AND ${groupOk} ORDER BY p.created_at DESC`).bind(...gb).all()).results.filter(visible) : [];
      const { results: rows } = await db.prepare(`SELECT p.*, ${U} FROM posts p JOIN users u ON u.id = p.user_id WHERE p.removed_at IS NULL AND p.pinned = 0 AND p.created_at < ? AND ${groupOk} ORDER BY p.created_at DESC LIMIT ?`).bind(before, ...gb, BOARD_PAGE * 3).all();
      const vis = rows.filter(visible), page = vis.slice(0, BOARD_PAGE), list = [...pins, ...page];
      const ids = list.map(p => p.id), comments = {};
      if (ids.length) {
        const { results: cs } = await db.prepare(`SELECT c.*, ${U} FROM post_comments c JOIN users u ON u.id = c.user_id WHERE c.removed_at IS NULL AND c.post_id IN (${ids.map(() => "?").join(",")}) ORDER BY c.created_at`).bind(...ids).all();
        for (const c of cs) {
          if (hide.has(c.user_id) || reported.has("comment:" + c.id) || (!isCoach && isHeld("comment:" + c.id) && c.user_id !== me.id)) continue;
          (comments[c.post_id] = comments[c.post_id] || []).push({ id: c.id, by: byOf(c, c.created_at), body: c.body, at: c.created_at, mine: c.user_id === me.id, held: isHeld("comment:" + c.id) || undefined, reports: isCoach ? open.get("comment:" + c.id) || undefined : undefined });
        }
      }
      const posts = list.map(p => ({ id: p.id, by: byOf(p, p.created_at), body: p.body, at: p.created_at, pinned: !!p.pinned, mine: p.user_id === me.id,
        held: isHeld("post:" + p.id) || undefined, reports: isCoach ? open.get("post:" + p.id) || undefined : undefined, comments: comments[p.id] || [] }));
      // The people the viewer has blocked, to unblock
      let blocked = [];
      if (!isCoach) {
        const { results: bl } = await db.prepare("SELECT u.id, u.name, u.username, u.avatar FROM blocks b JOIN users u ON u.id = b.blocked_id WHERE b.blocker_id = ? ORDER BY b.created_at DESC").bind(me.id).all();
        blocked = bl.map(u => ({ id: u.id, name: u.username || shortName(u.name), avatar: u.avatar || null }));
      }
      // The coach's queue: everything with an open report
      let review;
      if (isCoach) {
        review = [];
        const { results: rr } = await db.prepare("SELECT r.kind, r.item_id, r.reason, r.created_at, u.name AS who FROM reports r JOIN users u ON u.id = r.reporter_id WHERE r.resolved_at IS NULL ORDER BY r.created_at").all();
        const g = new Map();
        for (const r of rr) { const k = r.kind + ":" + r.item_id; if (!g.has(k)) g.set(k, { kind: r.kind, id: r.item_id, reasons: [], reporters: [], first: r.created_at }); const x = g.get(k); x.reasons.push(REPORT_WHY[r.reason] || "Something else"); x.reporters.push(r.who); }
        for (const x of g.values()) {
          const it = x.kind === "post"
            ? await db.prepare(`SELECT p.*, ${U} FROM posts p JOIN users u ON u.id = p.user_id WHERE p.id = ? AND p.removed_at IS NULL`).bind(x.id).first()
            : await db.prepare(`SELECT c.*, ${U}, p.body AS post_body FROM post_comments c JOIN users u ON u.id = c.user_id JOIN posts p ON p.id = c.post_id WHERE c.id = ? AND c.removed_at IS NULL AND p.removed_at IS NULL`).bind(x.id).first();
          if (!it) { await db.prepare("UPDATE reports SET resolved_at = ? WHERE kind = ? AND item_id = ?").bind(new Date().toISOString(), x.kind, x.id).run(); continue; }
          review.push({ ...x, body: it.body, at: it.created_at, by: byOf(it, it.created_at), post: it.post_body ? it.post_body.slice(0, 140) : undefined, held: x.reporters.length >= HOLD_AT });
        }
      }
      const meRow = await db.prepare("SELECT name, username, avatar FROM users WHERE id = ?").bind(me.id).first();
      return json({ ok: true, me: { name: isCoach ? shortName(meRow.name) : (meRow.username || shortName(meRow.name)), avatar: meRow.avatar || null, coach: isCoach },
        posts, more: vis.length > BOARD_PAGE || rows.length === BOARD_PAGE * 3, before: page.length ? page[page.length - 1].created_at : null, blocked, review, max: { post: POST_MAX, comment: COMMENT_MAX } });
    }
    if (path === "/board" && method === "POST") {
      const body = boardText((await readBody(request)).body, POST_MAX);
      if (!body) return err(400, "Write something to post.");
      const since = new Date(Date.now() - 864e5).toISOString();
      const n = await db.prepare("SELECT COUNT(*) AS c FROM posts WHERE user_id = ? AND created_at > ?").bind(me.id, since).first();
      if (!isCoach && ((n && n.c) || 0) >= POSTS_A_DAY) return err(429, `That's ${POSTS_A_DAY} posts in a day, the most there can be. Try again tomorrow.`);
      const id = randomId();
      await db.prepare("INSERT INTO posts (id, user_id, body, test, pinned, created_at) VALUES (?, ?, ?, ?, 0, ?)").bind(id, me.id, body, !isCoach && me.test ? 1 : 0, new Date().toISOString()).run();
      return json({ ok: true, id });
    }
    if (bM && bM[1] && !bM[2] && method === "DELETE") {
      const p = await seePost(bM[1]);
      if (!p || (p.user_id !== me.id && !isCoach)) return err(404, "That post has gone.");
      const now = new Date().toISOString();
      if (p.user_id === me.id) await db.batch([db.prepare("DELETE FROM post_comments WHERE post_id = ?").bind(p.id), db.prepare("DELETE FROM reports WHERE kind = 'post' AND item_id = ?").bind(p.id), db.prepare("DELETE FROM posts WHERE id = ?").bind(p.id)]);
      else await db.batch([db.prepare("UPDATE posts SET removed_at = ? WHERE id = ?").bind(now, p.id), db.prepare("UPDATE reports SET resolved_at = ? WHERE kind = 'post' AND item_id = ? AND resolved_at IS NULL").bind(now, p.id)]);
      return json({ ok: true });
    }
    if (bM && bM[1] && bM[2] === "pin" && method === "POST") {
      if (!isCoach) return err(403, "Only the coach can pin posts.");
      const p = await seePost(bM[1]);
      if (!p) return err(404, "That post has gone.");
      await db.prepare("UPDATE posts SET pinned = ? WHERE id = ?").bind(p.pinned ? 0 : 1, p.id).run();
      return json({ ok: true, pinned: !p.pinned });
    }
    if (bM && bM[1] && bM[2] === "comments" && method === "POST") {
      const p = await seePost(bM[1]);
      if (!p || (!isCoach && p.user_id !== me.id && await held("post", p.id))) return err(404, "That post has gone.");
      const body = boardText((await readBody(request)).body, COMMENT_MAX);
      if (!body) return err(400, "Write something first.");
      const n = await db.prepare("SELECT COUNT(*) AS c FROM post_comments WHERE user_id = ? AND created_at > ?").bind(me.id, new Date(Date.now() - 864e5).toISOString()).first();
      if (!isCoach && ((n && n.c) || 0) >= COMMENTS_A_DAY) return err(429, "That's the most comments for one day. Try again tomorrow.");
      const id = randomId();
      await db.prepare("INSERT INTO post_comments (id, post_id, user_id, body, created_at) VALUES (?, ?, ?, ?, ?)").bind(id, p.id, me.id, body, new Date().toISOString()).run();
      return json({ ok: true, id });
    }
    if (bcM && method === "DELETE") {
      // Your own comment, a comment on your post, or (the coach) any comment
      const c = await db.prepare("SELECT c.id, c.user_id, c.post_id FROM post_comments c WHERE c.id = ? AND c.removed_at IS NULL").bind(bcM[1]).first();
      const p = c && await seePost(c.post_id);
      if (!c || !p || (c.user_id !== me.id && p.user_id !== me.id && !isCoach)) return err(404, "That comment has gone.");
      const now = new Date().toISOString();
      if (isCoach && c.user_id !== me.id) await db.batch([db.prepare("UPDATE post_comments SET removed_at = ? WHERE id = ?").bind(now, c.id), db.prepare("UPDATE reports SET resolved_at = ? WHERE kind = 'comment' AND item_id = ? AND resolved_at IS NULL").bind(now, c.id)]);
      else await db.batch([db.prepare("DELETE FROM reports WHERE kind = 'comment' AND item_id = ?").bind(c.id), db.prepare("DELETE FROM post_comments WHERE id = ?").bind(c.id)]);
      return json({ ok: true });
    }
    // Find a post or comment the viewer can see (for reporting & blocking its author)
    const boardItem = async (kind, id) => {
      if (!/^[a-f0-9]{32}$/.test(String(id || ""))) return null;
      if (kind === "post") return seePost(id);
      if (kind !== "comment") return null;
      const c = await db.prepare(`SELECT c.*, ${U} FROM post_comments c JOIN users u ON u.id = c.user_id WHERE c.id = ? AND c.removed_at IS NULL`).bind(id).first();
      if (!c || !(await seePost(c.post_id))) return null;
      if (!isCoach && (await blockedWith()).has(c.user_id)) return null;
      return c;
    };
    if (path === "/board/report" && method === "POST") {
      if (isCoach) return err(400, "As the coach, remove it instead.");
      const b = await readBody(request), it = await boardItem(b.kind, b.id);
      if (!it) return err(404, "That's already gone.");
      if (it.user_id === me.id) return err(400, "You can delete your own instead.");
      const reason = REPORT_WHY[b.reason] ? b.reason : "other";
      const ins = await db.prepare("INSERT OR IGNORE INTO reports (kind, item_id, reporter_id, reason, created_at) VALUES (?, ?, ?, ?, ?)").bind(b.kind, it.id, me.id, reason, new Date().toISOString()).run();
      const r = await db.prepare("SELECT COUNT(*) AS c FROM reports WHERE kind = ? AND item_id = ? AND resolved_at IS NULL").bind(b.kind, it.id).first(), count = (r && r.c) || 0;
      // Tell Ellis about the first report & again when it's hidden for everyone (real members only)
      if (ins.meta && ins.meta.changes && !me.test && (count === 1 || count === HOLD_AT)) later(coachEmails(env, db).then(to => sendEmail(env, to, coachReportEmail(origin, { kind: b.kind, body: it.body, author: it.u_name, reason: REPORT_WHY[reason], count, hidden: count >= HOLD_AT }))));
      return json({ ok: true });
    }
    if (path === "/board/block" && method === "POST") {
      if (isCoach) return err(400, "The coach can't block members. Remove the post instead.");
      const b = await readBody(request), it = await boardItem(b.kind, b.id);
      if (!it) return err(404, "That's already gone.");
      if (it.user_id === me.id) return err(400, "You can't block yourself.");
      if (it.u_role === "coach") return err(400, "You can't block the coach. If something's not right, email support@projectresetglv.co.uk.");
      await db.prepare("INSERT OR IGNORE INTO blocks (blocker_id, blocked_id, created_at) VALUES (?, ?, ?)").bind(me.id, it.user_id, new Date().toISOString()).run();
      return json({ ok: true });
    }
    if (bbM && method === "DELETE") {
      await db.prepare("DELETE FROM blocks WHERE blocker_id = ? AND blocked_id = ?").bind(me.id, bbM[1]).run();
      return json({ ok: true });
    }
    // The coach's decision on something reported: remove it, or keep it (clears the reports & shows it again)
    if (path === "/board/review" && method === "POST") {
      if (!isCoach) return err(403, "Only the coach can do this.");
      const b = await readBody(request), kind = b.kind === "comment" ? "comment" : "post", id = String(b.id || ""), now = new Date().toISOString();
      if (!/^[a-f0-9]{32}$/.test(id)) return err(400, "Bad request");
      const stmts = [db.prepare("UPDATE reports SET resolved_at = ? WHERE kind = ? AND item_id = ? AND resolved_at IS NULL").bind(now, kind, id)];
      if (b.action === "remove") stmts.push(db.prepare(`UPDATE ${kind === "post" ? "posts" : "post_comments"} SET removed_at = ? WHERE id = ?`).bind(now, id));
      await db.batch(stmts);
      return json({ ok: true });
    }

    // Meals by others: every other client's saved favourites, with no names, so people can borrow meals for their plans.
    // Foods only: no protein, as everyone's portions differ. Whoever borrows a meal puts in their own protein when they log it.
    // Same meal saved by several people (same name & foods) shows once, with how many saved it. Test accounts only see
    // test accounts' meals & real members only real members' (the coach sees everyone's). A client who turns off
    // "Share my meals" (prefs.shareFavs === false) isn't included.
    if (path === "/meals/shared" && method === "GET") {
      const { results } = await db.prepare("SELECT id, prefs, test FROM users WHERE role = 'client' AND prefs IS NOT NULL").all();
      const pool = new Map(), norm = t => String(t || "").trim().replace(/\s+/g, " ").slice(0, 40);
      for (const u of results) {
        if (u.id === me.id) continue;
        if (me.role !== "coach" && !!u.test !== !!me.test) continue;
        let p; try { p = JSON.parse(u.prefs) || {}; } catch (e) { continue; }
        if (p.shareFavs === false || !Array.isArray(p.favs)) continue;
        for (const f of p.favs) {
          if (f && f.share === false) continue; // kept private when it was saved
          const name = norm(f && f.name), items = (Array.isArray(f && f.items) ? f.items : []).map(norm).filter(Boolean).slice(0, 20);
          if (!name || !items.length) continue;
          const key = name.toLowerCase() + "|" + items.map(x => x.toLowerCase()).sort().join(",");
          const e = pool.get(key);
          const photo = /^[a-f0-9]{32}$/.test(String(f.photo || "")) ? f.photo : null;
          if (e) { e.who.add(u.id); if (e.name === e.name.toLowerCase() && name !== name.toLowerCase()) e.name = name; if (!e.photo && photo) e.photo = photo; }
          else pool.set(key, { key, name, items, photo, who: new Set([u.id]) });
        }
      }
      const meals = [...pool.values()].map(e => ({ key: e.key, name: e.name.charAt(0).toUpperCase() + e.name.slice(1), items: e.items, photo: e.photo, saves: e.who.size }))
        .sort((a, b) => b.saves - a.saves || a.name.localeCompare(b.name)).slice(0, 300);
      return json({ ok: true, meals });
    }

    // ---------- meal photos ----------
    if (path === "/meal-photos" && method === "POST") {
      if (me.role !== "client") return err(403, "Only clients add meal photos.");
      if (me.status !== "active") return err(403, "Your targets haven't been set yet.");
      const b = await readBody(request, 400000);
      const m = String(b.data || "").match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
      if (!m) return err(400, "That photo couldn't be read. Try a JPG or PNG.");
      if (m[2].length > 300000) return err(413, "That photo is too large. Try a smaller one.");
      const c = await db.prepare("SELECT COUNT(*) AS n FROM meal_photos WHERE user_id = ?").bind(me.id).first();
      if (c && c.n >= MEAL_PHOTO_MAX) return err(413, "You've reached the limit for meal photos. Remove some from your favourites first.");
      const id = randomId();
      await db.prepare("INSERT INTO meal_photos (id, user_id, mime, data, created_at) VALUES (?, ?, ?, ?, ?)").bind(id, me.id, m[1], m[2], new Date().toISOString()).run();
      return json({ ok: true, id });
    }
    const mpM = path.match(/^\/meal-photos\/([a-f0-9]{32})(\/estimate)?$/);
    if (mpM && !mpM[2] && method === "GET") {
      const a = await db.prepare("SELECT p.mime, p.data, u.id AS uid, u.test, u.prefs FROM meal_photos p JOIN users u ON u.id = p.user_id WHERE p.id = ?").bind(mpM[1]).first();
      let ok = !!a && (me.role === "coach" || a.uid === me.id);
      // Someone else's: only while it's on a favourite they share in Meals by others (same group: test with test)
      if (a && !ok && me.role === "client" && me.status === "active" && !!a.test === !!me.test) {
        let p = {}; try { p = JSON.parse(a.prefs || "{}") || {}; } catch (e) {}
        ok = p.shareFavs !== false && Array.isArray(p.favs) && p.favs.some(f => f && f.photo === mpM[1] && f.share !== false);
      }
      if (!ok) return err(404, "Not found");
      const bytes = Uint8Array.from(atob(a.data), c => c.charCodeAt(0));
      return new Response(bytes, { headers: { "content-type": a.mime, "cache-control": "private, max-age=604800, immutable" } });
    }
    if (mpM && !mpM[2] && method === "DELETE") {
      await db.prepare("DELETE FROM meal_photos WHERE id = ? AND user_id = ?").bind(mpM[1], me.id).run();
      return json({ ok: true });
    }
    if (mpM && mpM[2] && method === "POST") {
      if (me.role !== "client") return err(403, "Only clients estimate their meals.");
      if (!env.ANTHROPIC_API_KEY) return err(503, "Protein estimates from photos aren't switched on yet.");
      const p = await db.prepare("SELECT mime, data, estimate FROM meal_photos WHERE id = ? AND user_id = ?").bind(mpM[1], me.id).first();
      if (!p) return err(404, "Not found");
      const b = await readBody(request);
      const items = (Array.isArray(b.items) ? b.items : []).map(x => String(x || "").trim().slice(0, 40)).filter(Boolean).slice(0, 25);
      const key = items.map(x => x.toLowerCase()).sort().join(",");
      if (p.estimate) { try { const e = JSON.parse(p.estimate); if (e.key === key && e.out) return json({ ok: true, ...e.out }); } catch (e) {} }
      const day = new Date().toISOString().slice(0, 10);
      const u = await db.prepare("SELECT n FROM ai_uses WHERE user_id = ? AND day = ?").bind(me.id, day).first();
      if (u && u.n >= AI_PER_DAY) return err(429, "That's today's limit for photo estimates. Put the protein in yourself for now.");
      await db.prepare("INSERT INTO ai_uses (user_id, day, n) VALUES (?, ?, 1) ON CONFLICT(user_id, day) DO UPDATE SET n = n + 1").bind(me.id, day).run();
      let out;
      try { out = await estimateProtein(env, p.mime, p.data, items); }
      catch (e) { console.error("meal photo estimate", e && e.message); return err(502, "Couldn't estimate that one just now. Put the protein in yourself, or try again in a minute."); }
      await db.prepare("UPDATE meal_photos SET estimate = ?, estimated_at = ? WHERE id = ?").bind(JSON.stringify({ key, out }), new Date().toISOString(), mpM[1]).run();
      return json({ ok: true, ...out });
    }

    if (path === "/prefs" && method === "POST") {
      if (me.role !== "client") return err(403, "Only clients have food settings.");
      const b = await readBody(request);
      if (!b || typeof b.prefs !== "object" || Array.isArray(b.prefs)) return err(400, "Bad settings");
      const text = JSON.stringify(b.prefs);
      if (text.length > 50000) return err(413, "Those settings are too large.");
      await db.prepare("UPDATE users SET prefs = ? WHERE id = ?").bind(text, me.id).run();
      return json({ ok: true });
    }

    if (path === "/intro" && method === "POST") {
      if (me.role !== "client") return err(403, "Only clients watch the intro videos.");
      const b = await readBody(request);
      const i = INTRO_VIDEOS.indexOf(String(b.video || ""));
      if (i < 0) return err(400, "Unknown video");
      const done = me.intro ? JSON.parse(me.intro) : {};
      if (INTRO_VIDEOS.slice(0, i).some(k => !done[k])) return err(400, "Watch the videos in order.");
      const launch = me.test ? "" : await getLaunch(db);
      if (launch && londonToday() < dayBefore(launch)) return err(400, "Your guides open on your Day Zero.");
      if (!done[INTRO_VIDEOS[i]]) done[INTRO_VIDEOS[i]] = new Date().toISOString();
      await db.prepare("UPDATE users SET intro = ? WHERE id = ?").bind(JSON.stringify(done), me.id).run();
      // Day Zero is the day their numbers appeared, so finishing the guides late doesn't delay Day 1.
      // (Anyone set up before the launch still starts from the launch's Day Zero.)
      let start_date = me.start_date;
      if (me.status === "active" && INTRO_VIDEOS.every(k => done[k])) {
        const logged = await db.prepare("SELECT 1 FROM logs WHERE user_id = ? LIMIT 1").bind(me.id).first();
        if (!logged && launch && me.start_date < dayBefore(launch)) { start_date = dayBefore(launch); await db.prepare("UPDATE users SET start_date = ? WHERE id = ?").bind(start_date, me.id).run(); }
      }
      return json({ ok: true, intro: done, start_date });
    }

    if (path === "/note" && method === "GET") {
      const n = await db.prepare("SELECT text, at FROM notes WHERE client_id = ?").bind(me.id).first();
      return json({ note: n || null });
    }

    // ---------- coach only ----------
    if (me.role !== "coach") return err(403, "Coach only");

    const cM = path.match(/^\/clients\/([a-f0-9]{32})(?:\/(targets|note|password|day1))?$/);
    if (cM) {
      const client = await db.prepare("SELECT * FROM users WHERE id = ? AND role = 'client'").bind(cM[1]).first();
      if (!client) return err(404, "Client not found");
      const b = method === "GET" ? {} : await readBody(request);

      if (cM[2] === "targets" && method === "POST") {
        const t = { steps: STEPS_TARGET, protein: Math.round(Number(b.protein)), water: Math.round(Number(b.water) * 10) / 10 };
        if (!(t.protein > 0 && t.water > 0)) return err(400, "Fill in protein & water.");
        if (client.status === "pending") {
          // Saved now, but held until exactly 24 hours after their assessment. Then the app shows them & emails the client.
          await db.prepare("UPDATE users SET targets = ?, assigned_at = COALESCE(assigned_at, ?) WHERE id = ? AND status = 'pending'")
            .bind(JSON.stringify(t), new Date().toISOString(), client.id).run();
          const started = await unlockDue(env, db, origin, client.id);
          return json({ ok: true, held: !started, unlock_at: new Date(unlockAt(client, await getLaunch(db))).toISOString() });
        } else {
          await db.prepare("UPDATE users SET targets = ? WHERE id = ?").bind(JSON.stringify(t), client.id).run();
        }
        return json({ ok: true });
      }
      // Skip Day Zero for a client who's on it (or still on the intro videos): today becomes their Day 1
      if (cM[2] === "day1" && method === "POST") {
        const fn = String(client.name || "They").trim().split(/\s+/)[0];
        if (client.status !== "active") return err(400, `Set ${fn}'s targets first.`);
        let intro = {}; try { intro = client.intro ? JSON.parse(client.intro) || {} : {}; } catch (e) {}
        const dn = client.start_date ? ymdDiff(client.start_date, londonToday()) : 0;
        if (INTRO_VIDEOS.every(k => intro[k]) && dn >= 1) return err(400, `${fn} is already on Day ${dn}.`);
        await startOnDay1(db, client);
        return json({ ok: true });
      }
      if (cM[2] === "note" && method === "PUT") {
        const text = String(b.text || "").slice(0, 4000);
        await db.prepare("INSERT INTO notes (client_id, text, at) VALUES (?, ?, ?) ON CONFLICT(client_id) DO UPDATE SET text = excluded.text, at = excluded.at")
          .bind(client.id, text, Date.now()).run();
        return json({ ok: true });
      }
      if (cM[2] === "password" && method === "POST") {
        if (String(b.password || "").length < 8) return err(400, "Use a password of at least 8 characters.");
        const { hash, salt } = await hashPassword(String(b.password));
        await db.batch([
          db.prepare("UPDATE users SET pw_hash = ?, pw_salt = ? WHERE id = ?").bind(hash, salt, client.id),
          db.prepare("DELETE FROM sessions WHERE user_id = ?").bind(client.id)
        ]);
        return json({ ok: true });
      }
      if (!cM[2] && method === "DELETE") {
        await db.batch([
          db.prepare("DELETE FROM logs WHERE user_id = ?").bind(client.id),
          db.prepare("DELETE FROM notes WHERE client_id = ?").bind(client.id),
          db.prepare("DELETE FROM photos WHERE user_id = ?").bind(client.id),
          db.prepare("DELETE FROM avatars WHERE user_id = ?").bind(client.id),
          db.prepare("DELETE FROM meal_photos WHERE user_id = ?").bind(client.id),
          db.prepare("DELETE FROM ai_uses WHERE user_id = ?").bind(client.id),
          db.prepare("DELETE FROM respects WHERE from_id = ? OR to_id = ?").bind(client.id, client.id),
          db.prepare("DELETE FROM post_comments WHERE user_id = ? OR post_id IN (SELECT id FROM posts WHERE user_id = ?)").bind(client.id, client.id),
          db.prepare("DELETE FROM posts WHERE user_id = ?").bind(client.id),
          db.prepare("DELETE FROM reports WHERE reporter_id = ?").bind(client.id),
          db.prepare("DELETE FROM blocks WHERE blocker_id = ? OR blocked_id = ?").bind(client.id, client.id),
          db.prepare("DELETE FROM assessments WHERE user_id = ?").bind(client.id),
          db.prepare("DELETE FROM sessions WHERE user_id = ?").bind(client.id),
          db.prepare("DELETE FROM users WHERE id = ?").bind(client.id)
        ]);
        return json({ ok: true });
      }
    }

    // ---------- discount codes for a mailing list ----------
    // The discounts (coupons) Ellis has made in Stripe, to pick from
    if (path === "/promo/coupons" && method === "GET") {
      try {
        const d = await stripeApi(env, "GET", "/coupons", { limit: "100" });
        return json({ coupons: (d.data || []).filter(c => c.valid).map(c => ({ id: c.id, name: c.name || c.id, percent_off: c.percent_off, amount_off: c.amount_off, currency: c.currency })) });
      } catch (e) { return err(e.status === 500 ? 500 : 502, e.message); }
    }
    // Make one-use codes for up to 10 people at a time (the page sends the list in batches, to stay inside Cloudflare's limits).
    // Anyone who already has a code for this discount keeps it, so running the same list twice is safe.
    if (path === "/promo/codes" && method === "POST") {
      const b = await readBody(request, 50000);
      const coupon = String(b.coupon || "").trim();
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(coupon)) return err(400, "Pick a discount first.");
      const expires = /^\d{4}-\d{2}-\d{2}$/.test(String(b.expires || "")) ? String(b.expires) : "";
      if (expires && expires < londonToday()) return err(400, "That expiry date has already passed.");
      const rows = Array.isArray(b.rows) ? b.rows.slice(0, 10) : [];
      const codes = [], errors = [];
      for (const row of rows) {
        const email = cleanEmail(row && row.email), name = String((row && row.name) || "").trim().slice(0, 80);
        if (!validEmail(email)) { errors.push({ email: String((row && row.email) || ""), name, error: "That isn't a valid email." }); continue; }
        const have = await db.prepare("SELECT code FROM promo_codes WHERE coupon = ? AND email = ?").bind(coupon, email).first();
        if (have) { codes.push({ name, email, code: have.code, existing: true }); continue; }
        let made = null, last = null;
        for (let i = 0; i < 4 && !made; i++) {
          const p = { coupon, code: codeBase(name, email) + "-" + codeSuffix(), max_redemptions: "1", "metadata[email]": email, "metadata[name]": name, "metadata[made_by]": "Project Reset app" };
          if (expires) p.expires_at = String(londonEndOfDay(expires));
          try { made = await stripeApi(env, "POST", "/promotion_codes", p); }
          catch (e) {
            last = e;
            // A wrong key or missing permission fails the same way for everyone, so stop & say so
            if (e.status === 500 || e.status === 401 || e.status === 403) return err(e.status === 500 ? 500 : 502, e.message);
            if (!/already exists/i.test(e.message)) break; // only a clashing code is worth another go
          }
        }
        if (!made) { errors.push({ email, name, error: last ? last.message : "Couldn't make a code." }); continue; }
        await db.prepare("INSERT OR IGNORE INTO promo_codes (code, coupon, email, name, stripe_id, expires, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .bind(made.code, coupon, email, name, made.id, expires, new Date().toISOString()).run();
        codes.push({ name, email, code: made.code, existing: false });
      }
      return json({ codes, errors });
    }
    // Every code made so far for a discount, to download again
    if (path === "/promo/codes" && method === "GET") {
      const coupon = String(new URL(request.url).searchParams.get("coupon") || "");
      const st = db.prepare("SELECT code, coupon, email, name, expires, created_at FROM promo_codes WHERE coupon = ? ORDER BY created_at");
      const r = await st.bind(coupon).all();
      return json({ codes: r.results || [] });
    }

    // Invite links Ellis makes himself, for clients who didn't come through Stripe
    if (path === "/invites" && method === "POST") {
      const b = await readBody(request);
      const email = cleanEmail(b.email), name = String(b.name || "").trim().slice(0, 80);
      if (!validEmail(email)) return err(400, "Enter a valid email.");
      const taken = await db.prepare("SELECT id FROM users WHERE email = ?").bind(email).first();
      if (taken) return err(409, "There's already an account with that email.");
      let inv = await db.prepare("SELECT * FROM invites WHERE email = ? AND used_at IS NULL AND session_id LIKE 'manual-%'").bind(email).first();
      if (!inv) {
        const token = randomId(24);
        await db.prepare("INSERT INTO invites (token, session_id, email, name, customer, created_at) VALUES (?, ?, ?, ?, ?, ?)")
          .bind(token, "manual-" + token, email, name, "", new Date().toISOString()).run();
        inv = { token, email, name };
      } else if (name && name !== inv.name) {
        await db.prepare("UPDATE invites SET name = ? WHERE token = ?").bind(name, inv.token).run();
      }
      const link = `${origin}/start?invite=${inv.token}`;
      const emailed = b.send ? await sendEmail(env, email, welcomeEmail(origin, { name: name || inv.name || "", link })) : null;
      return json({ link, email, name: name || inv.name || "", emailed });
    }
    // Everyone who paid through Stripe, with their personal sign-up link, so Ellis can send it or put it on a gift card
    // ---------- reservations (coach) ----------
    if (path === "/reservations" && method === "GET") {
      const s = await getReserve(db), now = reserveNow(s);
      const r = await db.prepare("SELECT session_id, name, email, address, amount, full_amount, code, charge_date, status, invoice_id, invoice_url, error, created_at, gift, gift_to, mail_name, agree_code, dates_email_at FROM reservations WHERE status != 'started' ORDER BY created_at DESC LIMIT 2000").all();
      // Each person's private link to agree to the rules & terms, & when they did
      const done = Object.fromEntries(((await db.prepare("SELECT session_id, MIN(agreed_at) AS at FROM agreements WHERE mode = 'buy' AND session_id IS NOT NULL GROUP BY session_id").all()).results || []).map(x => [x.session_id, x.at]));
      for (const x of r.results || []) if (!x.agree_code) { x.agree_code = randomId(); await db.prepare("UPDATE reservations SET agree_code = ? WHERE session_id = ? AND agree_code IS NULL").bind(x.agree_code, x.session_id).run(); }
      const list = (r.results || []).map(({ agree_code, ...x }) => ({ ...x, mail_name: greetName(x) || "", address: x.address ? JSON.parse(x.address) : null, agreed_at: done[x.session_id] || null, agree_link: `${origin}/agree?r=${agree_code}` }));
      return json({ settings: s, now: { ...now, day: longDay(now.date) }, link: origin + "/reserve", list, email: { from: String(env.EMAIL_FROM || ""), test: await testEmails(db, me), ...await datesFor(db, s.date) } });
    }
    // Emails people who reserved before the new dates & terms: a test to Ellis, or one separate email each, only ever once
    if (path === "/reservations/email" && method === "POST") {
      const b = await readBody(request), s = await getReserve(db);
      const why = w => w.error || w.skipped || "the email service didn't take it";
      if (b.test) {
        // Several addresses can get the test. They're remembered in the database for next time (never in the code, which is public)
        const to = [...new Set(String(b.to || me.email).toLowerCase().split(/[\s,;]+/).filter(Boolean))], wrong = to.find(x => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(x));
        if (wrong) return err(400, `"${wrong}" isn't a full email address.`);
        if (!to.length || to.length > 5) return err(400, "Add between 1 & 5 email addresses for the test.");
        await db.prepare("INSERT INTO settings (key, value) VALUES ('test_emails', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(JSON.stringify(to)).run();
        const d = await datesFor(db, s.date), link = `${origin}/agree?r=test`;
        const m = datesMovedEmail(origin, { name: me.name, link, ...d });
        for (const x of to) {
          const w = await sendEmail(env, x, { ...m, subject: "[Test] " + m.subject });
          if (!w.ok) return err(502, `The test to ${x} didn't send: ` + why(w));
        }
        return json({ ok: true, to: to.join(" & ") });
      }
      const people = Array.isArray(b.people) ? b.people.slice(0, 200) : [];
      if (!people.length) return err(400, "Tick at least one person.");
      const sent = [], skipped = [], failed = [];
      for (const x of people) {
        const r = await db.prepare("SELECT * FROM reservations WHERE session_id = ?").bind(String(x.id || "")).first();
        if (!r) continue;
        const agreed = await db.prepare("SELECT id FROM agreements WHERE session_id = ? AND mode = 'buy' LIMIT 1").bind(r.session_id).first();
        if (agreed || r.dates_email_at || !["scheduled", "needs_invoice"].includes(r.status)) { skipped.push(r.name); continue; }
        // A corrected address is saved, so their copy of what they agree to goes there too
        const to = String(x.email || r.email).trim().toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) { failed.push(`${r.name}: check the email address`); continue; }
        const greet = String(x.name || "").trim().slice(0, 80) || greetName(r);
        // Marked as sent first, so pressing twice can't email anyone twice
        const now = new Date().toISOString(), code = r.agree_code || randomId();
        const w0 = await db.prepare("UPDATE reservations SET dates_email_at = ?, agree_code = ?, email = ?, mail_name = ?, updated_at = ? WHERE session_id = ? AND dates_email_at IS NULL").bind(now, code, to, greet, now, r.session_id).run();
        if (w0 && w0.meta && w0.meta.changes === 0) { skipped.push(r.name); continue; }
        const w = await sendEmail(env, to, datesMovedEmail(origin, { name: greet, link: `${origin}/agree?r=${code}`, ...await datesFor(db, r.charge_date) }));
        if (w.ok) sent.push(r.name);
        else { await db.prepare("UPDATE reservations SET dates_email_at = NULL WHERE session_id = ?").bind(r.session_id).run(); failed.push(`${r.name}: ${why(w)}`); }
      }
      return json({ ok: true, sent, skipped, failed });
    }
    if (path === "/reserve/settings" && method === "PUT") {
      const b = await readBody(request), s = await getReserve(db);
      const ymd = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || "")) && !isNaN(Date.parse(v));
      const pence = v => Math.round(Number(v) * 100);
      const next = { ...s };
      if ("open" in b) next.open = !!b.open;
      if ("date" in b) { if (!ymd(b.date)) return err(400, "Pick a charge date."); if (b.date <= londonToday()) return err(400, "The charge date needs to be after today."); next.date = b.date; }
      if ("price" in b) { const p = pence(b.price); if (!(p >= 100 && p <= 100000)) return err(400, "Enter a price in pounds, like 129."); next.price = p; }
      if ("priceAfter" in b) { if (b.priceAfter === "" || b.priceAfter == null) next.priceAfter = null; else { const p = pence(b.priceAfter); if (!(p >= 100 && p <= 100000)) return err(400, "Enter the later price in pounds, like 159."); next.priceAfter = p; } }
      if ("priceAfterFrom" in b) { if (b.priceAfterFrom && !ymd(b.priceAfterFrom)) return err(400, "Pick the date the later price starts."); next.priceAfterFrom = b.priceAfterFrom || ""; }
      await db.prepare("INSERT INTO settings (key, value) VALUES ('reserve', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(JSON.stringify(next)).run();
      return json({ ok: true, settings: next });
    }
    // Moves every reservation that's still to be charged onto the current charge date
    if (path === "/reserve/move" && method === "POST") {
      const s = await getReserve(db);
      const r = await db.prepare("SELECT * FROM reservations WHERE status IN ('scheduled', 'needs_invoice') AND charge_date != ?").bind(s.date).all();
      let moved = 0; const failed = [];
      for (const x of r.results || []) {
        try {
          if (x.invoice_id) await stripeApi(env, "POST", "/invoices/" + encodeURIComponent(x.invoice_id), { automatically_finalizes_at: String(Math.floor(londonAt(s.date, RESERVE_HOUR) / 1000)) }, INVOICE_VERSION);
          await db.prepare("UPDATE reservations SET charge_date = ?, updated_at = ? WHERE session_id = ?").bind(s.date, new Date().toISOString(), x.session_id).run();
          moved++;
        } catch (e) { failed.push(`${x.name}: ${e.message}`); }
      }
      return json({ ok: true, moved, failed });
    }
    const rvM = path.match(/^\/reservations\/(cs_[A-Za-z0-9_]+)\/(cancel|retry)$/);
    if (rvM && method === "POST") {
      const x = await db.prepare("SELECT * FROM reservations WHERE session_id = ?").bind(rvM[1]).first();
      if (!x) return err(404, "No such reservation");
      if (rvM[2] === "retry") {
        if (x.status !== "needs_invoice") return err(400, "This reservation is already set up.");
        const sch = await scheduleReservation(env, db, x);
        return sch.ok ? json({ ok: true }) : err(502, "Stripe said: " + sch.error);
      }
      if (x.status === "paid") return err(400, "They've already paid. Refund them in Stripe instead.");
      if (x.status === "cancelled") return json({ ok: true });
      if (x.invoice_id) {
        try {
          const inv = await stripeApi(env, "GET", "/invoices/" + encodeURIComponent(x.invoice_id), null, INVOICE_VERSION);
          if (inv.status === "draft") await stripeApi(env, "DELETE", "/invoices/" + encodeURIComponent(x.invoice_id), null, INVOICE_VERSION);
          else if (inv.status === "open") await stripeApi(env, "POST", "/invoices/" + encodeURIComponent(x.invoice_id) + "/void", {}, INVOICE_VERSION);
          else if (inv.status === "paid") { await db.prepare("UPDATE reservations SET status = 'paid' WHERE session_id = ?").bind(x.session_id).run(); return err(400, "They've already paid. Refund them in Stripe instead."); }
        } catch (e) { if (e.status !== 404) return err(502, "Stripe said: " + e.message); }
      }
      await db.prepare("UPDATE reservations SET status = 'cancelled', updated_at = ? WHERE session_id = ?").bind(new Date().toISOString(), x.session_id).run();
      return json({ ok: true });
    }

    if (path === "/buyers" && method === "GET") {
      const r = await db.prepare("SELECT i.token, i.email, i.name, i.created_at, i.used_at, r.status AS reserve_status, r.charge_date AS reserve_date, r.gift AS gift, r.gift_to AS gift_to FROM invites i LEFT JOIN reservations r ON r.session_id = i.session_id WHERE i.session_id NOT LIKE 'manual-%' ORDER BY i.created_at DESC LIMIT 2000").all();
      return json({ buyers: (r.results || []).map(i => ({ ...i, link: `${origin}/start?invite=${i.token}` })) });
    }
    if (path === "/invites" && method === "GET") {
      const r = await db.prepare("SELECT token, email, name, created_at, used_at FROM invites WHERE session_id LIKE 'manual-%' ORDER BY created_at DESC LIMIT 30").all();
      return json({ invites: (r.results || []).map(i => ({ ...i, link: `${origin}/start?invite=${i.token}` })) });
    }

    if (path === "/test-client" && method === "POST") {
      const b = await readBody(request);
      const email = cleanEmail(b.email);
      const name = String(b.name || "Test Client").trim().slice(0, 80) || "Test Client";
      if (!validEmail(email)) return err(400, "Enter a valid email for the test account.");
      if (String(b.password || "").length < 8) return err(400, "Use a password of at least 8 characters.");
      const taken = await db.prepare("SELECT id FROM users WHERE email = ?").bind(email).first();
      if (taken) return err(409, "There's already an account with that email.");
      const { hash, salt } = await hashPassword(String(b.password));
      const id = randomId();
      const targets = { steps: STEPS_TARGET, protein: 150, water: 3 };
      // Test accounts skip onboarding & the intro guides: they log straight into the app, on Day Zero or Day 1
      const now = new Date().toISOString();
      const intro = Object.fromEntries(INTRO_VIDEOS.map(k => [k, now]));
      const start = b.start === "one" ? dayBefore(londonToday()) : londonToday();
      await db.prepare("INSERT INTO users (id, email, name, role, pw_hash, pw_salt, status, form, targets, start_date, created_at, assigned_at, test, intro) VALUES (?, ?, ?, 'client', ?, ?, 'active', ?, ?, ?, ?, ?, 1, ?)")
        .bind(id, email, name, hash, salt, JSON.stringify({ name, email, test: true }), JSON.stringify(targets), start, now, now, JSON.stringify(intro)).run();
      return json({ ok: true });
    }

    if (path === "/settings" && method === "PUT") {
      const b = await readBody(request);
      if (b.dox !== undefined) {
        const v = b.dox === "test" ? "test" : "all";
        await db.prepare("INSERT INTO settings (key, value) VALUES ('dox', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(JSON.stringify({ mode: v === "test" ? "testonly" : "all" })).run();
        return json({ ok: true, dox: v });
      }
      if (b.launch !== undefined) {
        const v = String(b.launch || "");
        if (v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) return err(400, "Pick a valid date");
        await db.prepare("INSERT INTO settings (key, value) VALUES ('launch', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(JSON.stringify({ date: v })).run();
        return json({ ok: true });
      }
      // The quote at the top of every client's Morning
      if (b.quote !== undefined) {
        const text = String((b.quote && b.quote.text) || "").trim().slice(0, 1000), by = String((b.quote && b.quote.by) || "").trim().slice(0, 200);
        if (!text) await db.prepare("DELETE FROM settings WHERE key = 'quote'").run();
        else await db.prepare("INSERT INTO settings (key, value) VALUES ('quote', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(JSON.stringify({ text, by })).run();
        if (b.weeks === undefined) return json({ ok: true });
      }
      if (b.weeks === null) await db.prepare("DELETE FROM settings WHERE key = 'weeks'").run();
      else {
        if (!Array.isArray(b.weeks) || b.weeks.length < 3 || b.weeks.length > 4) return err(400, "Bad settings");
        await db.prepare("INSERT INTO settings (key, value) VALUES ('weeks', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
          .bind(JSON.stringify(b.weeks.map(w => ({ ...(w || {}), steps: STEPS_TARGET }))).slice(0, 20000)).run();
      }
      return json({ ok: true });
    }

    return err(404, "Not found");
  } catch (e) {
    if (e instanceof SyntaxError || e.message === "too large") return err(400, "Bad request");
    console.error(e);
    return err(500, "Something went wrong. Try again.");
  }
}
