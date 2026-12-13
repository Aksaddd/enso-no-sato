// Central place for every environment variable the rewards program reads.
// Each wallet integration switches itself on only once all of its variables are set,
// so the site keeps working (web card only) before the Apple/Google accounts exist.

const fromBase64 = (v) => (v ? Buffer.from(v, 'base64').toString('utf8') : '');

const env = process.env;

const config = {
    baseUrl: (env.PUBLIC_BASE_URL || 'https://www.ensonosato.com').replace(/\/+$/, ''),

    restaurant: {
        name: 'Ensō no Sato',
        phone: '631-470-4589',
        address: '273 Main Street, Huntington, NY 11743',
        website: 'https://www.ensonosato.com',
        // Used by Apple Wallet to surface the card on the lock screen near the restaurant.
        latitude: parseFloat(env.REWARDS_LATITUDE || '40.8716'),
        longitude: parseFloat(env.REWARDS_LONGITUDE || '-73.4265')
    },

    apple: {
        passTypeIdentifier: env.APPLE_PASS_TYPE_ID || '',
        teamIdentifier: env.APPLE_TEAM_ID || '',
        signerCert: fromBase64(env.APPLE_PASS_CERT_PEM_BASE64),
        signerKey: fromBase64(env.APPLE_PASS_KEY_PEM_BASE64),
        signerKeyPassphrase: env.APPLE_PASS_KEY_PASSPHRASE || undefined,
        wwdr: fromBase64(env.APPLE_WWDR_PEM_BASE64),
        apnsHost: env.APNS_HOST || 'https://api.push.apple.com'
    },

    google: {
        issuerId: env.GOOGLE_WALLET_ISSUER_ID || '',
        serviceAccount: (() => {
            try {
                return env.GOOGLE_WALLET_SERVICE_ACCOUNT_BASE64
                    ? JSON.parse(fromBase64(env.GOOGLE_WALLET_SERVICE_ACCOUNT_BASE64))
                    : null;
            } catch (e) {
                console.error('[rewards] GOOGLE_WALLET_SERVICE_ACCOUNT_BASE64 is not valid base64 JSON');
                return null;
            }
        })(),
        classSuffix: env.GOOGLE_WALLET_CLASS_SUFFIX || 'enso_rewards'
    }
};

config.apple.enabled = Boolean(
    config.apple.passTypeIdentifier && config.apple.teamIdentifier &&
    config.apple.signerCert && config.apple.signerKey && config.apple.wwdr
);
config.google.enabled = Boolean(config.google.issuerId && config.google.serviceAccount);

module.exports = config;
