// Shared by join + card pages: renders the wallet buttons and stores the card token.
// NOTE: before launch, replace these generic buttons with Apple's official
// "Add to Apple Wallet" badge and Google's "Add to Google Wallet" button artwork
// (both brand guidelines require the official assets).
window.EnsoRewards = (function () {
    var KEY = 'ensoRewardsToken';
    var walletIcon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true">' +
        '<rect x="3" y="5" width="18" height="14" rx="3"/><path d="M3 9h18"/><path d="M15 14h3"/></svg>';

    function isIOS() {
        return /iPad|iPhone|iPod/.test(navigator.userAgent) ||
            (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    }
    function isAndroid() { return /Android/i.test(navigator.userAgent); }

    function button(href, small, big) {
        var a = document.createElement('a');
        a.className = 'wallet-btn';
        a.href = href;
        a.innerHTML = walletIcon + '<span><small></small><span class="big"></span></span>';
        a.querySelector('small').textContent = small;
        a.querySelector('.big').textContent = big;
        return a;
    }

    function renderWallets(container, token, wallets) {
        container.innerHTML = '';
        var t = encodeURIComponent(token);
        var apple = wallets && wallets.apple ? button('/api/rewards/apple-pass?t=' + t, 'Add to', 'Apple Wallet') : null;
        var google = wallets && wallets.google ? button('/api/rewards/google-pass?t=' + t, 'Add to', 'Google Wallet') : null;
        // Put the button for this phone's platform first.
        var order = isAndroid() ? [google, apple] : [apple, google];
        if (isIOS()) order = [apple, google];
        order.forEach(function (b) { if (b) container.appendChild(b); });
        if (!apple && !google) container.classList.add('hidden');
    }

    function saveToken(t) { try { localStorage.setItem(KEY, t); } catch (e) {} }
    function loadToken() { try { return localStorage.getItem(KEY); } catch (e) { return null; } }
    function clearToken() { try { localStorage.removeItem(KEY); } catch (e) {} }

    return { renderWallets: renderWallets, saveToken: saveToken, loadToken: loadToken, clearToken: clearToken };
})();
