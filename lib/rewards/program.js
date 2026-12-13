// Pure business rules shared by the API, Apple pass and Google pass.
const { Settings } = require('./models');

async function getSettings() {
    let settings = await Settings.findOne({ key: 'main' });
    if (!settings) {
        try {
            settings = await Settings.create({ key: 'main' });
        } catch (e) {
            // Another request created it first.
            settings = await Settings.findOne({ key: 'main' });
        }
    }
    return settings;
}

// points = floor(subtotalDollars × pointsPerDollar)
function pointsForAmount(amountCents, pointsPerDollar) {
    return Math.floor((amountCents / 100) * pointsPerDollar);
}

function activeRewards(settings) {
    return (settings.rewards || []).filter((r) => r.active).sort((a, b) => a.cost - b.cost);
}

// The cheapest reward the member can't afford yet, or null if they can afford all of them.
function nextReward(points, settings) {
    return activeRewards(settings).find((r) => r.cost > points) || null;
}

function nextRewardText(points, settings) {
    const next = nextReward(points, settings);
    if (next) return `${next.name} · ${next.cost - points} pts away`;
    const top = activeRewards(settings).slice(-1)[0];
    return top ? 'Every reward is unlocked' : '';
}

function availableRewards(points, settings) {
    return activeRewards(settings).filter((r) => r.cost <= points);
}

function formatCardNumber(n) {
    return String(n).replace(/(\d{4})(\d{3})(\d{3})/, '$1 $2 $3');
}

// US-focused phone normalization; returns digits with country code or '' if invalid.
function normalizePhone(input) {
    const digits = String(input || '').replace(/\D/g, '');
    if (digits.length === 10) return '1' + digits;
    if (digits.length === 11 && digits.startsWith('1')) return digits;
    if (digits.length >= 11 && digits.length <= 15 && String(input).trim().startsWith('+')) return digits;
    return '';
}

function formatPhone(digits) {
    const m = String(digits).match(/^1(\d{3})(\d{3})(\d{4})$/);
    return m ? `(${m[1]}) ${m[2]}-${m[3]}` : '+' + digits;
}

function memberSince(date) {
    return new Date(date).toLocaleDateString('en-US', { month: 'short', year: 'numeric', timeZone: 'America/New_York' });
}

function publicMember(member, settings) {
    return {
        firstName: member.firstName,
        lastName: member.lastName,
        cardNumber: member.cardNumber,
        cardNumberFormatted: formatCardNumber(member.cardNumber),
        points: member.points,
        lifetimePoints: member.lifetimePoints,
        visits: member.visits,
        memberSince: memberSince(member.createdAt),
        nextReward: nextReward(member.points, settings),
        nextRewardText: nextRewardText(member.points, settings),
        lastActivity: member.lastActivity,
        status: member.status
    };
}

module.exports = {
    getSettings,
    pointsForAmount,
    activeRewards,
    nextReward,
    nextRewardText,
    availableRewards,
    formatCardNumber,
    normalizePhone,
    formatPhone,
    memberSince,
    publicMember
};
