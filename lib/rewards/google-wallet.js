// Google Wallet loyalty card. No SDK needed: the "Save to Google Wallet" link is a
// JWT signed with the service account key, and updates go through the REST API.
const crypto = require('crypto');
const config = require('./config');
const program = require('./program');

const API = 'https://walletobjects.googleapis.com/walletobjects/v1';
const SCOPE = 'https://www.googleapis.com/auth/wallet_object.issuer';

const b64url = (obj) => Buffer.from(typeof obj === 'string' ? obj : JSON.stringify(obj)).toString('base64url');

function signJwt(payload) {
    const sa = config.google.serviceAccount;
    const unsigned = `${b64url({ alg: 'RS256', typ: 'JWT' })}.${b64url(payload)}`;
    const signature = crypto.createSign('RSA-SHA256').update(unsigned).sign(sa.private_key, 'base64url');
    return `${unsigned}.${signature}`;
}

const classId = () => `${config.google.issuerId}.${config.google.classSuffix}`;
const objectId = (member) => `${config.google.issuerId}.member_${member.serialNumber.replace(/-/g, '')}`;

function loyaltyClass(settings) {
    return {
        id: classId(),
        issuerName: config.restaurant.name,
        programName: settings.programName,
        programLogo: {
            sourceUri: { uri: `${config.baseUrl}/assets/icon-512.png` },
            contentDescription: { defaultValue: { language: 'en-US', value: 'Ensō no Sato' } }
        },
        heroImage: {
            sourceUri: { uri: `${config.baseUrl}/assets/rewards/wallet-hero.jpg` },
            contentDescription: { defaultValue: { language: 'en-US', value: 'Nigiri at Ensō no Sato' } }
        },
        hexBackgroundColor: '#0a0a0a',
        countryCode: 'US',
        reviewStatus: 'UNDER_REVIEW',
        multipleDevicesAndHoldersAllowedStatus: 'ONE_USER_ALL_DEVICES',
        locations: [{ latitude: config.restaurant.latitude, longitude: config.restaurant.longitude }],
        homepageUri: { uri: config.restaurant.website, description: 'Ensō no Sato' }
    };
}

function loyaltyObject(member, settings) {
    const rewards = program.activeRewards(settings).map((r) => `${r.cost} pts — ${r.name}`).join('\n');
    return {
        id: objectId(member),
        classId: classId(),
        state: member.status === 'active' ? 'ACTIVE' : 'INACTIVE',
        accountId: program.formatCardNumber(member.cardNumber),
        accountName: [member.firstName, member.lastName].filter(Boolean).join(' '),
        loyaltyPoints: { label: 'Points', balance: { int: member.points } },
        barcode: {
            type: 'QR_CODE',
            value: member.cardNumber,
            alternateText: program.formatCardNumber(member.cardNumber)
        },
        textModulesData: [
            { id: 'next', header: 'Next reward', body: program.nextRewardText(member.points, settings) || '—' },
            { id: 'activity', header: 'Latest activity', body: member.lastActivity || 'Welcome to Ensō Rewards.' },
            { id: 'rewards', header: 'Rewards', body: rewards || 'Rewards coming soon.' },
            { id: 'terms', header: 'Terms', body: settings.terms }
        ],
        linksModuleData: {
            uris: [
                { id: 'card', uri: `${config.baseUrl}/rewards/card.html#t=${member.accessToken}`, description: 'Balance & history' },
                { id: 'phone', uri: `tel:+1${config.restaurant.phone.replace(/\D/g, '')}`, description: 'Call to reserve' }
            ]
        }
    };
}

// Link the member taps to add the card. The class rides along so it is created on first save.
function saveUrl(member, settings) {
    if (!config.google.enabled) throw new Error('Google Wallet is not configured');
    const jwt = signJwt({
        iss: config.google.serviceAccount.client_email,
        aud: 'google',
        typ: 'savetowallet',
        origins: [config.baseUrl],
        payload: {
            loyaltyClasses: [loyaltyClass(settings)],
            loyaltyObjects: [loyaltyObject(member, settings)]
        }
    });
    return `https://pay.google.com/gp/v/save/${jwt}`;
}

let cachedToken = null;
async function accessToken() {
    if (cachedToken && cachedToken.expiresAt > Date.now() + 60_000) return cachedToken.token;
    const sa = config.google.serviceAccount;
    const now = Math.floor(Date.now() / 1000);
    const assertion = signJwt({
        iss: sa.client_email, scope: SCOPE, aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600
    });
    const res = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion })
    });
    if (!res.ok) throw new Error(`Google token error ${res.status}: ${await res.text()}`);
    const data = await res.json();
    cachedToken = { token: data.access_token, expiresAt: Date.now() + data.expires_in * 1000 };
    return cachedToken.token;
}

async function api(method, path, body) {
    const res = await fetch(`${API}${path}`, {
        method,
        headers: { authorization: `Bearer ${await accessToken()}`, 'content-type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(8000)
    });
    return res;
}

// Push the member's latest balance to Google. A 404 just means they never saved the card.
async function updateMember(member, settings, message) {
    if (!config.google.enabled) return { updated: false };
    try {
        const id = encodeURIComponent(objectId(member));
        const res = await api('PUT', `/loyaltyObject/${id}`, loyaltyObject(member, settings));
        if (res.status === 404) return { updated: false };
        if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
        if (message) {
            // Shows as a notification on the member's phone.
            await api('POST', `/loyaltyObject/${id}/addMessage`, {
                message: { header: settings.programName, body: message, messageType: 'TEXT_AND_NOTIFY' }
            });
        }
        return { updated: true };
    } catch (err) {
        console.error('[rewards] Google Wallet update failed:', err.message);
        return { updated: false, error: err.message };
    }
}

// Pushes program-wide changes (name, logo) after settings are edited.
async function updateClass(settings) {
    if (!config.google.enabled) return;
    try {
        const res = await api('PATCH', `/loyaltyClass/${encodeURIComponent(classId())}`, {
            programName: settings.programName
        });
        if (!res.ok && res.status !== 404) console.error('[rewards] Google class update failed:', res.status);
    } catch (err) {
        console.error('[rewards] Google class update failed:', err.message);
    }
}

module.exports = { saveUrl, updateMember, updateClass, loyaltyObject, loyaltyClass };
