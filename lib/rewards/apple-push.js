// Tells iPhones that a member's pass changed. Apple Wallet pushes carry no content:
// the device calls our web service back and downloads the fresh pass.
// Wallet passes must use certificate-based APNs auth with the pass signing certificate.
const http2 = require('http2');
const config = require('./config');
const { PassRegistration } = require('./models');

const PUSH_TIMEOUT_MS = 8000;

function sendOne(client, pushToken) {
    return new Promise((resolve) => {
        const req = client.request({
            ':method': 'POST',
            ':path': `/3/device/${pushToken}`,
            'apns-topic': config.apple.passTypeIdentifier,
            'apns-push-type': 'background',
            'apns-priority': '5',
            'content-type': 'application/json'
        });
        let status = 0;
        let body = '';
        req.setTimeout(PUSH_TIMEOUT_MS, () => { req.close(); resolve({ pushToken, status: 0, body: 'timeout' }); });
        req.on('response', (headers) => { status = headers[':status']; });
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', () => resolve({ pushToken, status, body }));
        req.on('error', (err) => resolve({ pushToken, status: 0, body: err.message }));
        req.end('{}');
    });
}

// Push to every device holding this pass. Must be awaited: on Vercel the function
// is frozen as soon as the response is sent.
async function notifyPassUpdated(serialNumber) {
    if (!config.apple.enabled) return { sent: 0 };
    const regs = await PassRegistration.find({ serialNumber });
    if (!regs.length) return { sent: 0 };

    let client;
    try {
        client = http2.connect(config.apple.apnsHost, {
            cert: config.apple.signerCert,
            key: config.apple.signerKey,
            passphrase: config.apple.signerKeyPassphrase
        });
        client.on('error', (err) => console.error('[rewards] APNs connection error:', err.message));

        const tokens = [...new Set(regs.map((r) => r.pushToken))];
        const results = await Promise.all(tokens.map((t) => sendOne(client, t)));

        // 410 = the device removed the pass or the token is no longer valid.
        const gone = results.filter((r) => r.status === 410).map((r) => r.pushToken);
        if (gone.length) await PassRegistration.deleteMany({ serialNumber, pushToken: { $in: gone } });

        const failed = results.filter((r) => r.status !== 200 && r.status !== 410);
        if (failed.length) console.error('[rewards] APNs failures:', failed.map((f) => `${f.status} ${f.body}`).join('; '));

        return { sent: results.filter((r) => r.status === 200).length, failed: failed.length };
    } catch (err) {
        console.error('[rewards] APNs push error:', err.message);
        return { sent: 0, error: err.message };
    } finally {
        if (client) client.close();
    }
}

module.exports = { notifyPassUpdated };
