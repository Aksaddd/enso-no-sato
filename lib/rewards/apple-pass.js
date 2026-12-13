// Builds and signs the Apple Wallet store card (.pkpass) for a member.
const fs = require('fs');
const path = require('path');
const { PKPass } = require('passkit-generator');
const config = require('./config');
const program = require('./program');

const MODEL_DIR = path.join(__dirname, 'pass-model');

// Images are read once per serverless instance.
let imageBuffers;
function images() {
    if (!imageBuffers) {
        imageBuffers = {};
        for (const file of fs.readdirSync(MODEL_DIR)) {
            if (file.endsWith('.png')) imageBuffers[file] = fs.readFileSync(path.join(MODEL_DIR, file));
        }
    }
    return imageBuffers;
}

function passJson(member, settings) {
    const { restaurant } = config;
    const fullName = [member.firstName, member.lastName].filter(Boolean).join(' ');
    const rewardsList = program.activeRewards(settings)
        .map((r) => `${r.cost} pts — ${r.name}${r.description ? `\n${r.description}` : ''}`)
        .join('\n\n');

    return {
        formatVersion: 1,
        passTypeIdentifier: config.apple.passTypeIdentifier,
        teamIdentifier: config.apple.teamIdentifier,
        serialNumber: member.serialNumber,
        authenticationToken: member.authToken,
        webServiceURL: `${config.baseUrl}/api/wallet`,
        organizationName: restaurant.name,
        description: `${settings.programName} card`,
        logoText: settings.programName,
        backgroundColor: 'rgb(10,10,10)',
        foregroundColor: 'rgb(245,242,235)',
        labelColor: 'rgb(201,169,98)',
        sharingProhibited: true,
        locations: [{
            latitude: restaurant.latitude,
            longitude: restaurant.longitude,
            relevantText: 'Show your Ensō card before you pay to earn points.'
        }],
        maxDistance: 150,
        barcodes: [{
            format: 'PKBarcodeFormatQR',
            message: member.cardNumber,
            messageEncoding: 'iso-8859-1',
            altText: program.formatCardNumber(member.cardNumber)
        }],
        storeCard: {
            headerFields: [{
                key: 'points',
                label: 'POINTS',
                value: member.points,
                numberStyle: 'PKNumberStyleDecimal',
                changeMessage: 'You now have %@ points.'
            }],
            primaryFields: [{
                key: 'member',
                label: 'MEMBER',
                value: fullName
            }],
            secondaryFields: [{
                key: 'next',
                label: 'NEXT REWARD',
                value: program.nextRewardText(member.points, settings) || '—'
            }],
            auxiliaryFields: [{
                key: 'since',
                label: 'SINCE',
                value: program.memberSince(member.createdAt),
                textAlignment: 'PKTextAlignmentRight'
            }],
            backFields: [
                {
                    key: 'activity',
                    label: 'Latest activity',
                    value: member.lastActivity || 'Welcome to Ensō Rewards.',
                    changeMessage: '%@'
                },
                { key: 'card', label: 'Card number', value: program.formatCardNumber(member.cardNumber) },
                { key: 'lifetime', label: 'Lifetime points', value: member.lifetimePoints, numberStyle: 'PKNumberStyleDecimal' },
                { key: 'rewards', label: 'Rewards', value: rewardsList || 'Rewards coming soon.' },
                {
                    key: 'how',
                    label: 'How it works',
                    value: `Earn ${settings.pointsPerDollar} point${settings.pointsPerDollar === 1 ? '' : 's'} for every $1 spent. Show this card to your server before paying.`
                },
                {
                    key: 'manage',
                    label: 'Your card online',
                    value: `${config.baseUrl}/rewards/card.html#t=${member.accessToken}`,
                    attributedValue: `<a href="${config.baseUrl}/rewards/card.html#t=${member.accessToken}">View balance & history</a>`
                },
                { key: 'reserve', label: 'Reservations', value: restaurant.phone, dataDetectorTypes: ['PKDataDetectorTypePhoneNumber'] },
                { key: 'address', label: 'Visit us', value: restaurant.address, dataDetectorTypes: ['PKDataDetectorTypeAddress'] },
                { key: 'website', label: 'Website', value: restaurant.website, dataDetectorTypes: ['PKDataDetectorTypeLink'] },
                { key: 'terms', label: 'Terms', value: settings.terms }
            ]
        }
    };
}

async function buildPass(member, settings) {
    if (!config.apple.enabled) throw new Error('Apple Wallet is not configured');
    const pass = new PKPass(
        { ...images(), 'pass.json': Buffer.from(JSON.stringify(passJson(member, settings))) },
        {
            wwdr: config.apple.wwdr,
            signerCert: config.apple.signerCert,
            signerKey: config.apple.signerKey,
            signerKeyPassphrase: config.apple.signerKeyPassphrase
        }
    );
    return pass.getAsBuffer();
}

module.exports = { buildPass, passJson };
