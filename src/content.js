// Fixes garbled text on web.archive.org replay pages.
//
// The approach is simple: re-fetch the same URL to get the raw bytes, detect
// the encoding ourselves, decode again, and replace the document.
//
// Why re-fetch: the browser has already decoded a charset-less response with
// the locale default (usually windows-1252), and any byte it could not decode
// has collapsed into U+FFFD. The original bytes cannot be recovered from the
// DOM, so fetching again is the only option. cache: 'force-cache' means this
// normally comes from the HTTP cache and costs web.archive.org nothing.
//
// Why not id_: the extension runs on web.archive.org, so Wayback's rewritten
// links and toolbar keep working as they are. The Go proxy this was ported
// from needed id_ because it changed the origin; that constraint is gone here.

'use strict';

(() => {
  const api = globalThis.browser ?? globalThis.chrome;

  const FETCH_TIMEOUT_MS = 15000;
  const UNHIDE_SAFETY_MS = 4000;

  const state = {
    bytes: null, // raw bytes, reused for manual overrides and for on/off
    hint: '', // Wayback's x-archive-guessed-charset
    result: null, // most recent detection result
    original: '', // encoding the browser used before the replacement
    target: '', // encoding to use when on; empty means on/off is meaningless
    applied: false, // whether the document was replaced
    eligible: false, // is this frame a candidate (valid UTF-8 means no)
    damage: null, // set when the page was already broken before archiving
  };

  if (window.wjpRan) return;
  window.wjpRan = true;

  let hideStyle = null;

  function hide() {
    const root = document.documentElement;
    if (!root || hideStyle) return;
    hideStyle = document.createElement('style');
    hideStyle.textContent = 'html{visibility:hidden!important}';
    root.appendChild(hideStyle);
    // Whatever happens, the page must become visible again in the end.
    setTimeout(unhide, UNHIDE_SAFETY_MS);
  }

  function unhide() {
    if (hideStyle) {
      hideStyle.remove();
      hideStyle = null;
    }
  }

  /** Never touch anything that is not HTML (images, PDFs, plain text). */
  function isHTMLDocument() {
    const type = (document.contentType || '').toLowerCase();
    return type === '' || type.includes('html');
  }

  /**
   * Rewrite charset declarations in the document to utf-8.
   * The replacement document is an already decoded string, so the declaration
   * no longer affects interpretation, but leaving it would be a lie when the
   * user saves the page or views its source.
   */
  function rewriteDeclarations(html) {
    return html.replace(
      /(<meta[^>]*?charset\s*=\s*["']?\s*)([A-Za-z0-9_.:-]+)/gi,
      '$1utf-8'
    );
  }

  /**
   * Replace the whole document with the decoded HTML.
   *
   * document.write is the direct way to do it and is the path Chrome takes.
   * Firefox refuses it from a content script: document.open() throws
   * SecurityError ("The operation is insecure"), because the sandbox's
   * expanded principal does not count as same origin with the document. There
   * the document element is swapped out instead.
   */
  function replaceDocument(html, applied) {
    const src = rewriteDeclarations(html);
    try {
      document.open();
      document.write(src);
      document.close();
    } catch {
      swapDocumentElement(src);
    }
    state.applied = applied;
  }

  /**
   * The Firefox path: parse off to the side and swap the result in.
   *
   * Nodes inserted this way never run their scripts, which would cost us
   * Wayback's toolbar and its link rewriting, so every script element is
   * recreated afterwards -- an element the parser has not seen before runs
   * when it is inserted.
   */
  function swapDocumentElement(src) {
    const parsed = new DOMParser().parseFromString(src, 'text/html');
    document.replaceChild(
      document.importNode(parsed.documentElement, true),
      document.documentElement
    );
    for (const old of [...document.querySelectorAll('script')]) {
      const el = document.createElement('script');
      for (const attr of [...old.attributes]) {
        el.setAttribute(attr.name, attr.value);
      }
      el.textContent = old.textContent;
      old.replaceWith(el);
    }
  }

  /**
   * Turn the conversion on or off.
   *
   * Off reproduces the browser's own interpretation (the garbled state) by
   * decoding the raw bytes with the characterSet from before the replacement.
   * No re-fetch and no reload needed.
   * @param {boolean} enabled
   * @returns {boolean} whether the state could be switched
   */
  function setEnabled(enabled) {
    if (!convertible()) return false;
    if (enabled === state.applied) return true; // already there
    const encoding = enabled ? state.target : state.original;
    replaceDocument(wjpDecode(state.bytes, encoding), enabled);
    return true;
  }

  /**
   * Is on/off meaningful here?
   *
   * state.target is only filled in once a replacement has actually happened.
   * It stays empty for pages where detection failed and for pages where the
   * browser's interpretation already matched ("no conversion needed"), which
   * is exactly the set where switching would change nothing.
   */
  function convertible() {
    return Boolean(state.bytes && state.target);
  }

  async function fetchBytes() {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const res = await fetch(location.href, {
        cache: 'force-cache',
        signal: controller.signal,
      });
      // Do not filter on the status code. Wayback replays the status of the
      // day, so what is archived can be a 404 or a 500 page
      // (member.nifty.ne.jp/papa-goma/ 2001 is nifty's Japanese error page,
      // served as 404). The browser renders that body like any other, so the
      // extension should fix it too. Rejecting here meant state.eligible never
      // got set, which disabled the manual override as well.
      const type = (res.headers.get('content-type') || '').toLowerCase();
      // A missing Content-Type is the very symptom we are fixing, so let it through.
      if (type && !type.includes('html') && !type.includes('text/')) return null;
      state.hint = res.headers.get('x-archive-guessed-charset') || '';
      // Copy into an array this world owns. In Firefox the bytes fetch hands
      // back belong to the page's compartment, and deriving a view from them
      // (subarray, slice) trips the security wrapper with "Permission denied
      // to access property constructor". Detection slices the head off to
      // look for a declared charset, so it threw on every page that was not
      // already valid UTF-8 -- exactly the ones worth fixing. Decoding the
      // whole array never derives a view, which is why the earlier checks
      // passed and the failure only surfaced as a silent no-op.
      // Chrome has no such wrappers and is unaffected either way.
      const raw = new Uint8Array(await res.arrayBuffer());
      const bytes = new Uint8Array(raw.length);
      bytes.set(raw);
      return bytes;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async function run() {
    if (!isHTMLDocument()) return;
    hide();
    try {
      const bytes = await fetchBytes();
      if (!bytes || bytes.length === 0) return;

      // A frame that is valid UTF-8 cannot be garbled in the first place.
      // This excludes Wayback's toolbar and wrappers, and keeps a manual
      // override from hitting them by accident.
      //
      // ISO-2022-JP is the exception: every byte is 7-bit, so it comes out
      // valid as UTF-8 too. Rejecting it here killed not just detection but
      // the manual override from the popup as well (a frame without
      // state.eligible stays quiet in onMessage).
      if (wjpValidUTF8(bytes) && !wjpHasJISEscape(bytes)) {
        // Unless the damage predates the archive. Nothing can be done about
        // those bytes, but the frame still answers the popup so it can say so
        // rather than leaving the user with a silent no-op.
        //
        // state.bytes stays empty on purpose: a manual override here would
        // decode intact UTF-8 with a Japanese codec and garble what is left.
        const damage = wjpDamage(bytes);
        if (damage.damaged) {
          state.damage = damage;
          state.eligible = true;
        }
        return;
      }

      state.bytes = bytes;
      state.eligible = true;

      // Replacing overwrites characterSet, so record it first. Switching back
      // off decodes with this.
      state.original = (document.characterSet || '').toLowerCase() || 'utf-8';

      const result = wjpDetect(bytes, state.hint, '');
      state.result = result;

      // Do nothing when detection failed. Leaving the browser's interpretation
      // in place is safer than replacing on a guess, and it keeps non-Japanese
      // pages (Korean, Russian, ...) intact.
      if (result.reason === 'fallback') return;

      // Leave pages the browser already reads correctly alone.
      // (Pages of that era land here when they do carry a <meta charset>.)
      if (state.original === result.encoding) return;

      state.target = result.encoding;
      replaceDocument(wjpDecode(bytes, result.encoding), true);
    } finally {
      unhide();
    }
  }

  /** Manual override from the popup: ignore detection and use the given codec. */
  function applyForced(label) {
    if (!state.bytes) return null;
    const result = wjpDetect(state.bytes, state.hint, label);
    state.result = result;
    state.target = result.encoding;
    replaceDocument(wjpDecode(state.bytes, result.encoding), true);
    return result;
  }

  /** Current state, as reported to the popup. */
  function status() {
    return {
      encoding: state.result ? state.result.encoding : null,
      reason: state.result ? state.result.reason : null,
      applied: state.applied,
      convertible: convertible(),
      original: state.original,
      hint: state.hint,
      damaged: Boolean(state.damage),
      damageCount: state.damage ? state.damage.count : 0,
    };
  }

  api.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    // Answered by every frame, candidate or not. The popup sends this to the
    // top frame only, to tell "nothing to fix here" apart from "the content
    // script never ran in this tab" -- the two look identical otherwise, and
    // the second one is a page that could have been fixed.
    if (msg.type === 'ping') {
      sendResponse({ alive: true });
      return false;
    }

    // Frames that are not candidates (the toolbar and friends) stay quiet.
    // The popup only looks at the first frame that answers, which is how the
    // content frame gets picked.
    if (!state.eligible) return false;

    if (msg.type === 'status') {
      sendResponse(status());
      return false;
    }

    if (msg.type === 'force') {
      sendResponse(applyForced(msg.encoding) ? status() : null);
      return false;
    }

    // On/off. Flipping per frame would let frameset pages drift out of sync,
    // so the desired state is passed in instead (the popup sends to every
    // frame).
    if (msg.type === 'setEnabled') {
      sendResponse(setEnabled(msg.enabled) ? status() : null);
      return false;
    }

    return false;
  });

  run();
})();
