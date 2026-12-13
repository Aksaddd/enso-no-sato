// HTTP API for Ensō Rewards.
//
//   /api/rewards/*         public program info, sign-up, member card
//   /api/rewards/staff/*   staff console (staff PIN or manager login)
//   /api/rewards/admin/*   manager-only controls (existing admin login)
//   /api/wallet/v1/*       Apple Wallet web service (called by iPhones)
const crypto = require('crypto');
const express = require('express');
const bcrypt = require('bcryptjs');
const QRCode = require('qrcode');

const config = require('./config');
const program = require('./program');
const { Member, Transaction, PassRegistration, Staff } = require('./models');
const applePass = require('./apple-pass');
const applePush = require('./apple-push');
const googleWallet = require('./google-wallet');

const router = express.Router();

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const httpError = (status, message, extra = {}) => Object.assign(new Error(message), { status, extra });
const clean = (v, max = 120) => String(v == null ? '' : v).trim().slice(0, max);
const isObjectId = (id) => /^[a-f0-9]{24}$/i.test(String(id));

function safeEqual(a, b) {
    const ab = Buffer.from(String(a));
    const bb = Buffer.from(String(b));
    return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

// Small fixed-window limiter. Per serverless instance, so it's a speed bump, not a wall.
const buckets = new Map();
function rateLimit(name, max, windowMs) {
    return (req, res, next) => {
        const key = `${name}:${req.ip}`;
        const now = Date.now();
        const b = buckets.get(key);
        if (!b || b.reset < now) buckets.set(key, { count: 1, reset: now + windowMs });
        else if (++b.count > max) return res.status(429).json({ error: 'Too many attempts. Please wait a few minutes and try again.' });
        if (buckets.size > 5000) for (const [k, v] of buckets) if (v.reset < now) buckets.delete(k);
        next();
    };
}

function wallets() {
    return { apple: config.apple.enabled, google: config.google.enabled };
}

function cardUrl(member) {
    return `${config.baseUrl}/rewards/card.html#t=${member.accessToken}`;
}

const qrSvg = (text, opts = {}) => QRCode.toString(text, {
    type: 'svg', margin: 1, errorCorrectionLevel: 'M', color: { dark: '#0a0a0a', light: '#f5f2eb' }, ...opts
});

function withTimeout(promise, ms) {
    return Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), ms))]);
}

// After every balance change: refresh the pass on iPhones and Google Wallet.
// Awaited (with a cap) because serverless functions freeze once the response is sent.
async function syncWallets(member, settings, message) {
    await withTimeout(Promise.all([
        applePush.notifyPassUpdated(member.serialNumber),
        member.googleObjectSaved ? googleWallet.updateMember(member, settings, message) : Promise.resolve()
    ]), 9000);
}

function actor(req) {
    if (req.session.rewardsStaff) return { staffId: req.session.rewardsStaff.id, staffName: req.session.rewardsStaff.name };
    return { staffId: 'admin', staffName: 'Manager' };
}

function plural(n, word) {
    return `${n.toLocaleString('en-US')} ${word}${n === 1 ? '' : 's'}`;
}

// ---------------------------------------------------------------------------
// Auth middleware
// ---------------------------------------------------------------------------

function requireStaff(req, res, next) {
    if (req.session && (req.session.isAdmin || req.session.rewardsStaff)) return next();
    res.status(401).json({ error: 'Please sign in.' });
}

function requireManager(req, res, next) {
    if (req.session && req.session.isAdmin) return next();
    res.status(403).json({ error: 'Manager sign-in required.' });
}

async function loadCardMember(req) {
    const token = clean(req.get('x-card-token') || req.query.t, 64);
    if (!token) throw httpError(401, 'Missing card token.');
    const member = await Member.findOne({ accessToken: token });
    if (!member) throw httpError(404, 'Card not found.');
    return member;
}

// ---------------------------------------------------------------------------
// Public: program info & sign-up
// ---------------------------------------------------------------------------

router.get('/api/rewards/program', wrap(async (req, res) => {
    const s = await program.getSettings();
    res.json({
        enabled: s.enabled,
        programName: s.programName,
        pointsPerDollar: s.pointsPerDollar,
        welcomeBonus: s.welcomeBonus,
        rewards: program.activeRewards(s).map((r) => ({ id: r._id, name: r.name, description: r.description, cost: r.cost })),
        terms: s.terms,
        wallets: wallets()
    });
}));

router.post('/api/rewards/join', rateLimit('join', 8, 15 * 60 * 1000), wrap(async (req, res) => {
    const s = await program.getSettings();
    if (!s.enabled) throw httpError(403, 'Enrollment is closed right now.');

    // Honeypot: real people never see or fill this field.
    if (req.body.website) return res.json({ success: true });

    const firstName = clean(req.body.firstName, 60);
    const lastName = clean(req.body.lastName, 60);
    const phone = program.normalizePhone(req.body.phone);
    const email = clean(req.body.email, 120).toLowerCase();
    const birthday = clean(req.body.birthday, 5);

    if (!firstName) throw httpError(400, 'Please enter your first name.');
    if (!phone) throw httpError(400, 'Please enter a valid mobile number.');
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw httpError(400, 'Please check your email address.');
    if (birthday && !/^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(birthday)) throw httpError(400, 'Please check your birthday.');
    if (req.body.agree !== true && req.body.agree !== 'true' && req.body.agree !== 'on') {
        throw httpError(400, 'Please accept the program terms.');
    }

    let member;
    try {
        member = await Member.create({
            firstName, lastName, phone, email, birthday,
            marketingOptIn: req.body.marketingOptIn === true || req.body.marketingOptIn === 'true' || req.body.marketingOptIn === 'on',
            points: s.welcomeBonus,
            lifetimePoints: s.welcomeBonus,
            lastActivity: s.welcomeBonus ? `Welcome! ${plural(s.welcomeBonus, 'bonus point')} added.` : 'Welcome to Ensō Rewards.'
        });
    } catch (err) {
        if (err.code === 11000 && err.keyPattern && err.keyPattern.phone) {
            // Never hand out an existing card to whoever types the phone number.
            throw httpError(409, 'That number is already a member. Ask your server to pull up your card. They can send you its link.', { code: 'PHONE_EXISTS' });
        }
        if (err.code === 11000) {
            // Astronomically unlikely card-number/token collision: let the guest simply retry.
            throw httpError(503, 'Something went wrong. Please try again.');
        }
        throw err;
    }

    if (s.welcomeBonus) {
        await Transaction.create({ member: member._id, type: 'bonus', points: s.welcomeBonus, note: 'Welcome bonus', staffName: 'System' });
    }

    res.status(201).json({ success: true, accessToken: member.accessToken, wallets: wallets() });
}));

// ---------------------------------------------------------------------------
// Member card (authorized by the secret token in their card link)
// ---------------------------------------------------------------------------

router.get('/api/rewards/me', wrap(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const member = await loadCardMember(req);
    const s = await program.getSettings();
    const history = await Transaction.find({ member: member._id, type: { $ne: 'void' } })
        .sort({ createdAt: -1 }).limit(25).lean();
    res.json({
        member: program.publicMember(member, s),
        qrSvg: await qrSvg(member.cardNumber, { width: 220 }),
        available: program.availableRewards(member.points, s).map((r) => ({ id: r._id, name: r.name, cost: r.cost })),
        rewards: program.activeRewards(s).map((r) => ({ id: r._id, name: r.name, description: r.description, cost: r.cost })),
        history: history.map((t) => ({
            type: t.type,
            points: t.points,
            label: t.type === 'earn' ? 'Dining visit'
                : t.type === 'redeem' ? `Redeemed: ${t.rewardName}`
                    : t.type === 'bonus' ? (t.note || 'Bonus')
                        : (t.note || 'Adjustment'),
            voided: t.voided,
            date: t.createdAt
        })),
        programName: s.programName,
        wallets: wallets()
    });
}));

router.get('/api/rewards/apple-pass', wrap(async (req, res) => {
    if (!config.apple.enabled) throw httpError(503, 'Apple Wallet is not available yet.');
    const member = await loadCardMember(req);
    const s = await program.getSettings();
    const buffer = await applePass.buildPass(member, s);
    res.set({
        'Content-Type': 'application/vnd.apple.pkpass',
        'Content-Disposition': 'attachment; filename="enso-rewards.pkpass"',
        'Cache-Control': 'no-store',
        'Last-Modified': member.passUpdatedAt.toUTCString()
    });
    res.send(buffer);
}));

router.get('/api/rewards/google-pass', wrap(async (req, res) => {
    if (!config.google.enabled) throw httpError(503, 'Google Wallet is not available yet.');
    const member = await loadCardMember(req);
    const s = await program.getSettings();
    if (!member.googleObjectSaved) {
        member.googleObjectSaved = true; // a later update 404s harmlessly if they never finish saving
        await member.save();
    }
    res.set('Cache-Control', 'no-store');
    res.redirect(302, googleWallet.saveUrl(member, s));
}));

// ---------------------------------------------------------------------------
// Apple Wallet web service — https://developer.apple.com/documentation/walletpasses
// ---------------------------------------------------------------------------

async function applePassAuth(req, res, next) {
    try {
        if (req.params.passTypeIdentifier !== config.apple.passTypeIdentifier) return res.sendStatus(404);
        const header = req.get('authorization') || '';
        const token = header.startsWith('ApplePass ') ? header.slice(10) : '';
        const member = await Member.findOne({ serialNumber: req.params.serialNumber });
        if (!member || !token || !safeEqual(token, member.authToken)) return res.sendStatus(401);
        req.member = member;
        next();
    } catch (err) {
        next(err);
    }
}

// Register a device to receive push updates for a pass.
router.post('/api/wallet/v1/devices/:deviceLibraryIdentifier/registrations/:passTypeIdentifier/:serialNumber',
    applePassAuth, wrap(async (req, res) => {
        const pushToken = clean(req.body && req.body.pushToken, 200);
        if (!pushToken) return res.sendStatus(400);
        const existing = await PassRegistration.findOneAndUpdate(
            { deviceLibraryIdentifier: req.params.deviceLibraryIdentifier, serialNumber: req.params.serialNumber },
            { $set: { pushToken, passTypeIdentifier: req.params.passTypeIdentifier } },
            { upsert: true, new: false }
        );
        res.sendStatus(existing ? 200 : 201);
    }));

// Which of this device's passes changed since the given tag?
router.get('/api/wallet/v1/devices/:deviceLibraryIdentifier/registrations/:passTypeIdentifier', wrap(async (req, res) => {
    if (req.params.passTypeIdentifier !== config.apple.passTypeIdentifier) return res.sendStatus(404);
    const regs = await PassRegistration.find({
        deviceLibraryIdentifier: req.params.deviceLibraryIdentifier,
        passTypeIdentifier: req.params.passTypeIdentifier
    }).lean();
    if (!regs.length) return res.sendStatus(204);

    const query = { serialNumber: { $in: regs.map((r) => r.serialNumber) } };
    const since = parseInt(req.query.passesUpdatedSince, 10);
    if (!Number.isNaN(since)) query.passUpdatedAt = { $gt: new Date(since) };

    const members = await Member.find(query, { serialNumber: 1, passUpdatedAt: 1 }).lean();
    if (!members.length) return res.sendStatus(204);
    const lastUpdated = Math.max(...members.map((m) => new Date(m.passUpdatedAt).getTime()));
    res.json({ serialNumbers: members.map((m) => m.serialNumber), lastUpdated: String(lastUpdated) });
}));

// Latest version of a pass.
router.get('/api/wallet/v1/passes/:passTypeIdentifier/:serialNumber', applePassAuth, wrap(async (req, res) => {
    const member = req.member;
    const ims = req.get('if-modified-since');
    if (ims && Math.floor(member.passUpdatedAt.getTime() / 1000) <= Math.floor(new Date(ims).getTime() / 1000)) {
        return res.sendStatus(304);
    }
    const s = await program.getSettings();
    const buffer = await applePass.buildPass(member, s);
    res.set({
        'Content-Type': 'application/vnd.apple.pkpass',
        'Last-Modified': member.passUpdatedAt.toUTCString(),
        'Cache-Control': 'no-store'
    });
    res.send(buffer);
}));

// Device removed the pass.
router.delete('/api/wallet/v1/devices/:deviceLibraryIdentifier/registrations/:passTypeIdentifier/:serialNumber',
    applePassAuth, wrap(async (req, res) => {
        await PassRegistration.deleteOne({
            deviceLibraryIdentifier: req.params.deviceLibraryIdentifier,
            serialNumber: req.params.serialNumber
        });
        res.sendStatus(200);
    }));

router.post('/api/wallet/v1/log', (req, res) => {
    const logs = (req.body && req.body.logs) || [];
    if (logs.length) console.warn('[rewards] Apple Wallet device log:', logs.slice(0, 10).join(' | '));
    res.sendStatus(200);
});

// ---------------------------------------------------------------------------
// Staff console
// ---------------------------------------------------------------------------

router.get('/api/rewards/staff/names', wrap(async (req, res) => {
    const staff = await Staff.find({ active: true }, { name: 1 }).sort({ name: 1 }).lean();
    res.json({ staff: staff.map((s) => ({ id: s._id, name: s.name })) });
}));

router.post('/api/rewards/staff/login', rateLimit('staff-login', 20, 15 * 60 * 1000), wrap(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const { staffId, pin } = req.body || {};
    if (!isObjectId(staffId) || !/^\d{4,8}$/.test(String(pin || ''))) throw httpError(400, 'Choose your name and enter your PIN.');
    const staff = await Staff.findOne({ _id: staffId, active: true });
    if (!staff) throw httpError(401, 'Incorrect PIN.');
    if (staff.lockedUntil && staff.lockedUntil > new Date()) {
        throw httpError(423, 'Too many wrong PINs. Try again in 15 minutes or ask a manager.');
    }
    if (!bcrypt.compareSync(String(pin), staff.pinHash)) {
        staff.failedAttempts += 1;
        if (staff.failedAttempts >= 5) {
            staff.failedAttempts = 0;
            staff.lockedUntil = new Date(Date.now() + 15 * 60 * 1000);
        }
        await staff.save();
        throw httpError(401, 'Incorrect PIN.');
    }
    staff.failedAttempts = 0;
    staff.lockedUntil = undefined;
    await staff.save();

    req.session.rewardsStaff = { id: String(staff._id), name: staff.name };
    req.session.save((err) => {
        if (err) return res.status(500).json({ error: 'Session error' });
        res.json({ success: true, name: staff.name });
    });
}));

router.post('/api/rewards/staff/logout', (req, res) => {
    if (req.session) {
        delete req.session.rewardsStaff;
        if (req.body && req.body.all) delete req.session.isAdmin;
    }
    res.json({ success: true });
});

router.get('/api/rewards/staff/session', (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (req.session && req.session.isAdmin) return res.json({ authenticated: true, role: 'manager', name: req.session.rewardsStaff ? req.session.rewardsStaff.name : 'Manager' });
    if (req.session && req.session.rewardsStaff) return res.json({ authenticated: true, role: 'staff', name: req.session.rewardsStaff.name });
    res.status(401).json({ authenticated: false });
});

function staffMemberView(member, s) {
    return {
        id: member._id,
        ...program.publicMember(member, s),
        phone: program.formatPhone(member.phone),
        email: member.email,
        birthday: member.birthday,
        marketingOptIn: member.marketingOptIn,
        lastVisitAt: member.lastVisitAt,
        createdAt: member.createdAt,
        available: program.availableRewards(member.points, s).map((r) => ({ id: r._id, name: r.name, cost: r.cost }))
    };
}

router.get('/api/rewards/staff/members', requireStaff, wrap(async (req, res) => {
    const q = clean(req.query.q, 60);
    if (!q) return res.json({ members: [] });
    const s = await program.getSettings();
    const digits = q.replace(/\D/g, '');
    const or = [];
    if (digits.length >= 4) {
        or.push({ cardNumber: digits });
        or.push({ phone: { $regex: digits.replace(/^1(?=\d{10}$)/, '') + '$' } });
    }
    if (/[a-z]/i.test(q)) {
        const parts = q.split(/\s+/).map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
        if (parts.length > 1) {
            or.push({ firstName: new RegExp('^' + parts[0], 'i'), lastName: new RegExp('^' + parts.slice(1).join(' '), 'i') });
        } else {
            or.push({ firstName: new RegExp('^' + parts[0], 'i') }, { lastName: new RegExp('^' + parts[0], 'i') });
        }
    }
    if (!or.length) return res.json({ members: [] });
    const members = await Member.find({ $or: or }).sort({ lastVisitAt: -1, createdAt: -1 }).limit(20);
    res.json({ members: members.map((m) => staffMemberView(m, s)) });
}));

router.get('/api/rewards/staff/members/:id', requireStaff, wrap(async (req, res) => {
    if (!isObjectId(req.params.id)) throw httpError(404, 'Member not found.');
    const member = await Member.findById(req.params.id);
    if (!member) throw httpError(404, 'Member not found.');
    const s = await program.getSettings();
    const history = await Transaction.find({ member: member._id }).sort({ createdAt: -1 }).limit(50).lean();
    res.json({ member: staffMemberView(member, s), history });
}));

// Scanned card → member.
router.get('/api/rewards/staff/lookup/:cardNumber', requireStaff, wrap(async (req, res) => {
    const cardNumber = String(req.params.cardNumber).replace(/\D/g, '');
    const member = await Member.findOne({ cardNumber });
    if (!member) throw httpError(404, 'No member with that card number.');
    const s = await program.getSettings();
    res.json({ member: staffMemberView(member, s) });
}));

router.post('/api/rewards/staff/members/:id/earn', requireStaff, wrap(async (req, res) => {
    if (!isObjectId(req.params.id)) throw httpError(404, 'Member not found.');
    const s = await program.getSettings();
    if (!s.enabled) throw httpError(403, 'The rewards program is paused.');

    const amountCents = Math.round(parseFloat(String(req.body.amount).replace(/[$,\s]/g, '')) * 100);
    if (!Number.isFinite(amountCents) || amountCents <= 0) throw httpError(400, 'Enter the check subtotal.');
    if (amountCents > s.maxBillDollars * 100) {
        throw httpError(400, `Checks over $${s.maxBillDollars.toLocaleString('en-US')} need a manager adjustment.`);
    }
    const points = program.pointsForAmount(amountCents, s.pointsPerDollar);
    if (points <= 0) throw httpError(400, 'That subtotal is too small to earn points.');

    const recent = await Transaction.countDocuments({
        member: req.params.id, type: 'earn', voided: false, createdAt: { $gte: new Date(Date.now() - 24 * 3600 * 1000) }
    });
    if (recent >= s.maxEarnsPerDay) throw httpError(429, `This card has already earned ${s.maxEarnsPerDay} times in the last 24 hours. Ask a manager.`);

    const receiptRef = clean(req.body.receiptRef, 40);
    let txn;
    try {
        txn = await Transaction.create({
            member: req.params.id, type: 'earn', points, amountCents, receiptRef, ...actor(req)
        });
    } catch (err) {
        if (err.code === 11000) throw httpError(409, `Check #${receiptRef} has already earned points.`);
        throw err;
    }

    const message = `+${plural(points, 'point')} for your visit. Thank you for dining with us.`;
    const member = await Member.findOneAndUpdate(
        { _id: req.params.id, status: 'active' },
        {
            $inc: { points, lifetimePoints: points, visits: 1 },
            $set: { lastVisitAt: new Date(), lastActivity: message, passUpdatedAt: new Date() }
        },
        { new: true }
    );
    if (!member) {
        await Transaction.deleteOne({ _id: txn._id });
        throw httpError(403, 'This card is suspended or no longer exists.');
    }

    await syncWallets(member, s, message);
    res.json({ success: true, points, member: staffMemberView(member, s) });
}));

router.post('/api/rewards/staff/members/:id/redeem', requireStaff, wrap(async (req, res) => {
    if (!isObjectId(req.params.id)) throw httpError(404, 'Member not found.');
    const s = await program.getSettings();
    if (!s.enabled) throw httpError(403, 'The rewards program is paused.');
    const reward = isObjectId(req.body.rewardId) ? s.rewards.id(req.body.rewardId) : null;
    if (!reward || !reward.active) throw httpError(400, 'Choose a reward.');

    const message = `Redeemed: ${reward.name}. Enjoy!`;
    // Atomic: only succeeds if the balance still covers the reward.
    const member = await Member.findOneAndUpdate(
        { _id: req.params.id, status: 'active', points: { $gte: reward.cost } },
        { $inc: { points: -reward.cost }, $set: { lastActivity: message, passUpdatedAt: new Date() } },
        { new: true }
    );
    if (!member) throw httpError(400, 'Not enough points for this reward (or the card is suspended).');

    await Transaction.create({
        member: member._id, type: 'redeem', points: -reward.cost, rewardId: String(reward._id), rewardName: reward.name, ...actor(req)
    });
    await syncWallets(member, s, message);
    res.json({ success: true, reward: reward.name, member: staffMemberView(member, s) });
}));

// For a guest who lost their link or changed phones: they scan this QR to reopen their card.
router.get('/api/rewards/staff/members/:id/card-link', requireStaff, wrap(async (req, res) => {
    if (!isObjectId(req.params.id)) throw httpError(404, 'Member not found.');
    const member = await Member.findById(req.params.id);
    if (!member) throw httpError(404, 'Member not found.');
    const url = cardUrl(member);
    res.set('Cache-Control', 'no-store');
    res.json({ url, qrSvg: await qrSvg(url, { width: 260 }) });
}));

// ---------------------------------------------------------------------------
// Manager-only
// ---------------------------------------------------------------------------

router.get('/api/rewards/admin/stats', requireManager, wrap(async (req, res) => {
    const since = new Date(Date.now() - 30 * 24 * 3600 * 1000);
    const [members, newMembers, agg, recent] = await Promise.all([
        Member.countDocuments(),
        Member.countDocuments({ createdAt: { $gte: since } }),
        Transaction.aggregate([
            { $match: { createdAt: { $gte: since }, voided: false, type: { $in: ['earn', 'redeem'] } } },
            { $group: { _id: '$type', points: { $sum: '$points' }, count: { $sum: 1 }, cents: { $sum: '$amountCents' } } }
        ]),
        Transaction.find().sort({ createdAt: -1 }).limit(25).populate('member', 'firstName lastName cardNumber').lean()
    ]);
    const by = Object.fromEntries(agg.map((a) => [a._id, a]));
    res.json({
        members,
        newMembers30d: newMembers,
        visits30d: by.earn ? by.earn.count : 0,
        tracked30dCents: by.earn ? by.earn.cents : 0,
        pointsIssued30d: by.earn ? by.earn.points : 0,
        redemptions30d: by.redeem ? by.redeem.count : 0,
        pointsRedeemed30d: by.redeem ? -by.redeem.points : 0,
        recent: recent.map((t) => ({
            id: t._id, type: t.type, points: t.points, amountCents: t.amountCents, rewardName: t.rewardName,
            note: t.note, staffName: t.staffName, voided: t.voided, createdAt: t.createdAt, receiptRef: t.receiptRef,
            member: t.member ? { id: t.member._id, name: `${t.member.firstName} ${t.member.lastName}`.trim() } : null
        })),
        wallets: wallets()
    });
}));

// Printable QR for table tents / receipts that opens the sign-up page.
router.get('/api/rewards/admin/join-qr.svg', requireManager, wrap(async (req, res) => {
    res.type('image/svg+xml').send(await qrSvg(`${config.baseUrl}/join`, { width: 600, margin: 2, color: { dark: '#000000', light: '#ffffff' } }));
}));

router.post('/api/rewards/admin/members/:id/adjust', requireManager, wrap(async (req, res) => {
    if (!isObjectId(req.params.id)) throw httpError(404, 'Member not found.');
    const delta = parseInt(req.body.points, 10);
    const note = clean(req.body.note, 300);
    if (!Number.isInteger(delta) || delta === 0 || Math.abs(delta) > 100000) throw httpError(400, 'Enter a whole number of points.');
    if (!note) throw httpError(400, 'A reason is required for adjustments.');
    const s = await program.getSettings();

    const message = delta > 0 ? `+${plural(delta, 'point')}: ${note}` : `${plural(delta, 'point')}: ${note}`;
    const filter = { _id: req.params.id };
    if (delta < 0) filter.points = { $gte: -delta };
    const member = await Member.findOneAndUpdate(filter, {
        $inc: { points: delta, ...(delta > 0 ? { lifetimePoints: delta } : {}) },
        $set: { lastActivity: message, passUpdatedAt: new Date() }
    }, { new: true });
    if (!member) throw httpError(400, 'The member does not have that many points.');

    await Transaction.create({ member: member._id, type: 'adjust', points: delta, note, ...actor(req) });
    await syncWallets(member, s, message);
    res.json({ success: true, member: staffMemberView(member, s) });
}));

router.post('/api/rewards/admin/transactions/:id/void', requireManager, wrap(async (req, res) => {
    if (!isObjectId(req.params.id)) throw httpError(404, 'Transaction not found.');
    const txn = await Transaction.findOneAndUpdate(
        { _id: req.params.id, voided: false, type: { $ne: 'void' } },
        { $set: { voided: true } },
        { new: true }
    );
    if (!txn) throw httpError(400, 'This transaction was already voided.');

    const delta = -txn.points;
    const filter = { _id: txn.member };
    if (delta < 0) filter.points = { $gte: -delta };
    const inc = { points: delta };
    if (txn.points > 0) inc.lifetimePoints = delta;
    if (txn.type === 'earn') inc.visits = -1;
    const s = await program.getSettings();
    const message = txn.type === 'redeem' ? `${txn.rewardName} was returned to your balance.` : 'A transaction was corrected.';
    const member = await Member.findOneAndUpdate(filter, { $inc: inc, $set: { lastActivity: message, passUpdatedAt: new Date() } }, { new: true });
    if (!member) {
        await Transaction.updateOne({ _id: txn._id }, { $set: { voided: false } });
        throw httpError(409, 'The member has already spent these points. Use an adjustment instead.');
    }
    // Free the receipt number so the check can be credited correctly.
    if (txn.receiptRef) await Transaction.updateOne({ _id: txn._id }, { $set: { receiptRef: `${txn.receiptRef} (void ${String(txn._id).slice(-6)})` } });
    await Transaction.create({ member: member._id, type: 'void', points: delta, voidOf: txn._id, note: `Voided ${txn.type}`, ...actor(req) });
    await syncWallets(member, s, message);
    res.json({ success: true, member: staffMemberView(member, s) });
}));

router.put('/api/rewards/admin/members/:id', requireManager, wrap(async (req, res) => {
    if (!isObjectId(req.params.id)) throw httpError(404, 'Member not found.');
    const member = await Member.findById(req.params.id);
    if (!member) throw httpError(404, 'Member not found.');
    const s = await program.getSettings();

    if (req.body.firstName !== undefined) {
        const v = clean(req.body.firstName, 60);
        if (!v) throw httpError(400, 'First name is required.');
        member.firstName = v;
    }
    if (req.body.lastName !== undefined) member.lastName = clean(req.body.lastName, 60);
    if (req.body.email !== undefined) member.email = clean(req.body.email, 120).toLowerCase();
    if (req.body.phone !== undefined) {
        const p = program.normalizePhone(req.body.phone);
        if (!p) throw httpError(400, 'Invalid phone number.');
        member.phone = p;
    }
    if (req.body.status !== undefined) {
        if (!['active', 'suspended'].includes(req.body.status)) throw httpError(400, 'Invalid status.');
        member.status = req.body.status;
    }
    member.passUpdatedAt = new Date();
    try {
        await member.save();
    } catch (err) {
        if (err.code === 11000) throw httpError(409, 'Another member already uses that phone number.');
        throw err;
    }
    await syncWallets(member, s);
    res.json({ success: true, member: staffMemberView(member, s) });
}));

// Honors a guest's request to delete their data. Their pass stops updating.
router.delete('/api/rewards/admin/members/:id', requireManager, wrap(async (req, res) => {
    if (!isObjectId(req.params.id)) throw httpError(404, 'Member not found.');
    const member = await Member.findByIdAndDelete(req.params.id);
    if (!member) throw httpError(404, 'Member not found.');
    await Promise.all([
        Transaction.deleteMany({ member: member._id }),
        PassRegistration.deleteMany({ serialNumber: member.serialNumber })
    ]);
    res.json({ success: true });
}));

router.get('/api/rewards/admin/export.csv', requireManager, wrap(async (req, res) => {
    const members = await Member.find().sort({ createdAt: 1 }).lean();
    // Prefix cells that spreadsheets would execute as formulas.
    const cell = (v) => {
        let s = v == null ? '' : String(v);
        if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
        return `"${s.replace(/"/g, '""')}"`;
    };
    const rows = [['Card', 'First name', 'Last name', 'Phone', 'Email', 'Birthday', 'Marketing opt-in', 'Points', 'Lifetime points', 'Visits', 'Last visit', 'Joined', 'Status']];
    for (const m of members) {
        rows.push([m.cardNumber, m.firstName, m.lastName, program.formatPhone(m.phone), m.email, m.birthday,
            m.marketingOptIn ? 'yes' : 'no', m.points, m.lifetimePoints, m.visits,
            m.lastVisitAt ? new Date(m.lastVisitAt).toISOString().slice(0, 10) : '',
            new Date(m.createdAt).toISOString().slice(0, 10), m.status]);
    }
    res.set({
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="enso-rewards-members-${new Date().toISOString().slice(0, 10)}.csv"`,
        'Cache-Control': 'no-store'
    });
    res.send('﻿' + rows.map((r) => r.map(cell).join(',')).join('\r\n'));
}));

router.get('/api/rewards/admin/settings', requireManager, wrap(async (req, res) => {
    const s = await program.getSettings();
    res.json({ settings: s, wallets: wallets() });
}));

router.put('/api/rewards/admin/settings', requireManager, wrap(async (req, res) => {
    const s = await program.getSettings();
    const b = req.body || {};
    const num = (v, min, max) => {
        const n = Number(v);
        if (!Number.isFinite(n) || n < min || n > max) throw httpError(400, `Values must be between ${min} and ${max}.`);
        return n;
    };
    if (b.enabled !== undefined) s.enabled = Boolean(b.enabled);
    if (b.programName !== undefined) s.programName = clean(b.programName, 40) || 'Ensō Rewards';
    if (b.pointsPerDollar !== undefined) s.pointsPerDollar = num(b.pointsPerDollar, 0, 100);
    if (b.welcomeBonus !== undefined) s.welcomeBonus = Math.round(num(b.welcomeBonus, 0, 10000));
    if (b.maxBillDollars !== undefined) s.maxBillDollars = num(b.maxBillDollars, 1, 100000);
    if (b.maxEarnsPerDay !== undefined) s.maxEarnsPerDay = Math.round(num(b.maxEarnsPerDay, 1, 50));
    if (b.terms !== undefined) s.terms = clean(b.terms, 3000);
    if (Array.isArray(b.rewards)) {
        s.rewards = b.rewards.slice(0, 30).map((r) => {
            const name = clean(r.name, 60);
            const cost = Math.round(num(r.cost, 1, 1000000));
            if (!name) throw httpError(400, 'Every reward needs a name.');
            const out = { name, description: clean(r.description, 200), cost, active: r.active !== false };
            if (isObjectId(r.id || r._id)) out._id = r.id || r._id; // keep IDs stable for history
            return out;
        });
    }
    await s.save();
    // Pass contents (rewards list, terms) changed for everyone; Wallet picks it up on the
    // member's next update, so there's no mass push here.
    googleWallet.updateClass(s);
    res.json({ success: true, settings: s });
}));

router.get('/api/rewards/admin/staff', requireManager, wrap(async (req, res) => {
    const staff = await Staff.find({}, { pinHash: 0 }).sort({ active: -1, name: 1 }).lean();
    res.json({ staff });
}));

router.post('/api/rewards/admin/staff', requireManager, wrap(async (req, res) => {
    const name = clean(req.body.name, 40);
    const pin = String(req.body.pin || '');
    if (!name) throw httpError(400, 'Name is required.');
    if (!/^\d{4,8}$/.test(pin)) throw httpError(400, 'PIN must be 4–8 digits.');
    const staff = await Staff.create({ name, pinHash: bcrypt.hashSync(pin, 10) });
    res.status(201).json({ success: true, staff: { _id: staff._id, name: staff.name, active: staff.active } });
}));

router.put('/api/rewards/admin/staff/:id', requireManager, wrap(async (req, res) => {
    if (!isObjectId(req.params.id)) throw httpError(404, 'Staff member not found.');
    const staff = await Staff.findById(req.params.id);
    if (!staff) throw httpError(404, 'Staff member not found.');
    if (req.body.name !== undefined) staff.name = clean(req.body.name, 40) || staff.name;
    if (req.body.active !== undefined) staff.active = Boolean(req.body.active);
    if (req.body.pin) {
        if (!/^\d{4,8}$/.test(String(req.body.pin))) throw httpError(400, 'PIN must be 4–8 digits.');
        staff.pinHash = bcrypt.hashSync(String(req.body.pin), 10);
        staff.failedAttempts = 0;
        staff.lockedUntil = undefined;
    }
    await staff.save();
    res.json({ success: true });
}));

router.delete('/api/rewards/admin/staff/:id', requireManager, wrap(async (req, res) => {
    if (!isObjectId(req.params.id)) throw httpError(404, 'Staff member not found.');
    await Staff.findByIdAndDelete(req.params.id);
    res.json({ success: true });
}));

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

// eslint-disable-next-line no-unused-vars
router.use((err, req, res, next) => {
    if (!err.status) console.error('[rewards]', err);
    res.status(err.status || 500).json({ error: err.status ? err.message : 'Something went wrong. Please try again.', ...(err.extra || {}) });
});

module.exports = router;
