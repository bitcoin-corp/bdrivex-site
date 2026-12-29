// Signing in with bWalletX when it is on this same phone. The phone shows either this page or bWalletX, and bWalletX comes
// back to the FRONT page, usually in a new tab. So the sign-in is asked for together with Connect; the front page
// (bwx-connect.js) takes what the wallet signed and goes on to the page it was started on, which finishes it here.
const SIGNED = 'bdx:signed', BACK = 'bwx:back', WHERE = 'bdx:where'; // the first two for this tab, WHERE for every tab
const KNOWN = 'bwx:connected', PAIR = 'bwalletx.connect.pairing.v1'; // "<identity key> <pairing>", as bwx-connect.js keeps it
const take = (k) => { try { const v = sessionStorage.getItem(k); sessionStorage.removeItem(k); return v; } catch { return null; } };
const paired = () => { try { return JSON.parse(localStorage.getItem(PAIR)).c || ''; } catch { return ''; } };

export const onPhone = (C) => !!C?.isTouchDevice?.();
/** Bring bWalletX to the front. What it is asked for is waiting there already. */
export const openWallet = () => { location.href = 'bwalletx://open'; };
/** bWalletX opened a new tab, and the sign-in goes on there. Not a failure. */
export const inAnotherTab = (e) => e?.code === 'RETURNED_IN_ANOTHER_TAB';
export const ANOTHER_TAB = 'bWalletX opened a new tab, and your sign-in carries on there. You can close this one.';
export const HERE_INSTEAD = 'Sign in here instead';
export const noAnswer = (e) => /^NO_ANSWER/.test(e?.code || '');

/** Has the person just come back from bWalletX to this page? { signed }: with what it signed, or null when it signed nothing. */
export function cameBack() {
  const back = take(BACK), raw = take(SIGNED);
  let signed = null;
  try { signed = JSON.parse(raw); } catch {}
  return back || signed ? { signed } : null;
}

/** This pairing is with this wallet: it said so itself. */
export const remember = (key) => { const p = paired(); try { if (p) localStorage.setItem(KNOWN, `${key} ${p}`); } catch {} };
/** The paired wallet, without a question, when it is known to be this one. On a phone each question is a trip to bWalletX. */
export async function knownWallet(C, key) {
  const p = paired();
  try { if (!p || localStorage.getItem(KNOWN) !== `${key} ${p}`) return null; } catch { return null; }
  return C.restorePairing().catch(() => null);
}

/**
 * The challenge, the wallet's signature and the check, wherever they were left off.
 *   back: from cameBack(). Finish that sign-in, with the wallet that was just connected.
 *   Otherwise with the wallet in this browser, or one paired through `modal`.
 */
export async function signIn({ C, api, modal, back, onStatus }) {
  const ask = (identityKey) => api.post('/v1/auth/challenge', { identityKey });
  const verify = async (r, wallet, byPairing = true) => {
    const session = await api.post('/v1/auth/verify', { identityKey: r.identityKey, nonce: r.nonce, signature: r.signature });
    if (byPairing) remember(session.identityKey);
    return { session, wallet };
  };
  if (back) {
    const wallet = await C.restorePairing();
    if (back.signed) return verify(back.signed, wallet);
    if (!wallet) throw new Error('bWalletX isn’t connected yet. Sign in again.');
    const r = await C.signInWithBwalletX({ wallet, skipWaitForAuthentication: true, challenge: ask, onStatus });
    return verify(r, wallet);
  }
  let first = null;
  if (onPhone(C)) {
    try { localStorage.setItem(WHERE, JSON.stringify({ page: location.pathname, at: Date.now() })); } catch {}
    first = await ask().catch(() => null); // without it the wallet is asked afterwards
    const login = first && C.foldableLogin?.(first, location.origin);
    if (login) modal.login = login;
  }
  const r = await C.signInWithBwalletX({
    pairing: modal,
    reusePairing: !onPhone(C), // a new link opens bWalletX; an old pairing would wait in an app that is in the background
    onStatus,
    challenge: (identityKey) => { const c = first; first = null; return c || ask(identityKey); },
  });
  return verify(r, r.wallet, r.method === 'pairing');
}
