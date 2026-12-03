'use strict';

// ======================================================================================
// The phone link's crypto and wire format
// ======================================================================================
//
// HQ and the phone app talk through a relay each user deploys to their own Cloudflare account
// (relay/). The relay only passes frames along; everything between HQ and a phone is end-to-end
// encrypted, so the relay can neither read nor change it. The Android app's Link.kt implements the
// same steps, and tests/phone-link.test.cjs checks both against shared test vectors.
//
// Keys: ECDH on P-256 everywhere (WebCrypto here, javax.crypto on Android, no extra libraries).
// HQ and each phone keep a long-term key pair. Pairing happens once, by a QR code shown in HQ: it
// carries the relay's address, HQ's room on it, HQ's public key and a one-time 16-byte pairing code.
// The relay never sees the QR code, so it can neither pose as HQ (it lacks HQ's key) nor pair a phone
// of its own (it lacks the code).
//
// Each connection starts with a fresh handshake:
//   phone -> HQ  {t:"hello", v:1, id, e}                 e: the phone's ephemeral public key
//                (+ pub, pair when pairing: the phone's long-term key and HMAC(code, ...) over it)
//   HQ -> phone  {t:"welcome", v:1, e, name}             e: HQ's ephemeral public key
// Both sides then derive two keys with HKDF-SHA256 from ECDH(ephemeral, ephemeral) and
// ECDH(long-term, long-term): the first gives forward secrecy, the second proves who is at each end.
// Every later frame is {c: AES-256-GCM(json)} with an implicit counter as the nonce, one key per
// direction, so a frame that is replayed, reordered or dropped breaks the link instead of being taken.
// HQ's first sealed frame is {t:"ok"} and the phone's is {t:"hi", ...}: each side trusts the other
// only once the other's first frame opens.

const PhoneLink = (() => {
  const subtle = globalThis.crypto.subtle;
  const utf8 = new TextEncoder();
  const fromUtf8 = new TextDecoder('utf-8', { fatal: true });

  const VERSION = 1;
  const LABEL = 'hq-link-v1';
  const ECDH = { name: 'ECDH', namedCurve: 'P-256' };
  const PUBLIC_LEN = 65; // an uncompressed P-256 point
  const CODE_LEN = 16;   // bytes of a pairing code
  const MAX_FRAME = 8 * 1024 * 1024; // characters of one sealed frame: far above a board snapshot

  const concat = (...parts) => {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) { out.set(p, at); at += p.length; }
    return out;
  };

  /** Base64url without padding, as in the QR code and on the wire. */
  function b64u(bytes) {
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function unb64u(text, length = null) {
    if (typeof text !== 'string' || !/^[A-Za-z0-9_-]*$/.test(text)) throw new Error('bad base64url');
    const bin = atob(text.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((text.length + 3) % 4));
    const out = Uint8Array.from(bin, c => c.charCodeAt(0));
    if (length != null && out.length !== length) throw new Error('wrong length');
    return out;
  }

  const random = n => globalThis.crypto.getRandomValues(new Uint8Array(n));
  const sha256 = async (...parts) => new Uint8Array(await subtle.digest('SHA-256', concat(...parts)));

  /** A new key pair. HQ keeps its private key non-extractable (stored as a CryptoKey in IndexedDB). */
  const generate = (extractable = false) => subtle.generateKey(ECDH, extractable, ['deriveBits']);

  async function publicRaw(pair) {
    return new Uint8Array(await subtle.exportKey('raw', pair.publicKey));
  }

  /** Imports a peer's public key; WebCrypto refuses a point that is not on the curve. */
  async function importPublic(raw) {
    if (!(raw instanceof Uint8Array) || raw.length !== PUBLIC_LEN || raw[0] !== 4) throw new Error('not a P-256 public key');
    return subtle.importKey('raw', raw, ECDH, true, []);
  }

  async function dh(privateKey, publicKey) {
    return new Uint8Array(await subtle.deriveBits({ name: 'ECDH', public: publicKey }, privateKey, 256));
  }

  async function hkdf(ikm, salt, info, length) {
    const key = await subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
    return new Uint8Array(await subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info: utf8.encode(info) }, key, length * 8));
  }

  async function hmac(keyBytes, data) {
    const key = await subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return new Uint8Array(await subtle.sign('HMAC', key, data));
  }

  /** Compares two byte arrays in time that does not depend on where they differ. */
  function same(a, b) {
    if (a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
    return diff === 0;
  }

  /** A phone's id: the start of its long-term public key's hash. HQ keeps phones by it. */
  const phoneId = async staticPub => b64u(await sha256(staticPub)).slice(0, 22);

  /** What a pairing phone sends to prove it read the QR code: HMAC(code, label || its keys || HQ's key). */
  const pairProof = (code, phoneStatic, phoneEph, hqStatic) =>
    hmac(code, concat(utf8.encode(`${LABEL} pair`), phoneStatic, phoneEph, hqStatic));

  /**
   * The two directional keys of one connection. `ephPriv`/`staticPriv` are this side's private keys,
   * `peerEph`/`peerStatic` the other side's public CryptoKeys, and the raw ephemeral keys bind the
   * keys to this handshake.
   */
  async function sessionKeys({ ephPriv, staticPriv, peerEph, peerStatic, phoneEphRaw, hqEphRaw }) {
    const ikm = concat(await dh(ephPriv, peerEph), await dh(staticPriv, peerStatic));
    const salt = await sha256(utf8.encode(LABEL), phoneEphRaw, hqEphRaw);
    const okm = await hkdf(ikm, salt, `${LABEL} keys`, 64);
    return { toHq: okm.slice(0, 32), toPhone: okm.slice(32, 64) };
  }

  function nonce(counter) {
    const n = new Uint8Array(12);
    new DataView(n.buffer).setBigUint64(4, BigInt(counter));
    return n;
  }

  /**
   * One encrypted connection. Sealing and opening are queued, so frames go out, and are read, in
   * counter order even though WebCrypto is asynchronous.
   */
  class Channel {
    constructor(sendKey, recvKey) {
      this.keys = Promise.all([
        subtle.importKey('raw', sendKey, 'AES-GCM', false, ['encrypt']),
        subtle.importKey('raw', recvKey, 'AES-GCM', false, ['decrypt']),
      ]);
      this.sent = 0;
      this.received = 0;
      this.sendQueue = Promise.resolve();
      this.recvQueue = Promise.resolve();
      this.broken = false;
    }

    /** Seals `message` (any JSON) and hands the frame to `write`, in the order of the calls. */
    send(message, write) {
      const task = this.sendQueue.then(async () => {
        if (this.broken) return;
        const [key] = await this.keys;
        const sealed = await subtle.encrypt({ name: 'AES-GCM', iv: nonce(this.sent++), additionalData: utf8.encode(LABEL) },
          key, utf8.encode(JSON.stringify(message)));
        write(JSON.stringify({ c: b64u(new Uint8Array(sealed)) }));
      });
      this.sendQueue = task.catch(() => {});
      return task;
    }

    /** Opens a frame; resolves with its message, or rejects (and stays broken) if it does not open. */
    open(frame) {
      const task = this.recvQueue.then(async () => {
        if (this.broken) throw new Error('the link is broken');
        try {
          if (typeof frame !== 'string' || frame.length > MAX_FRAME) throw new Error('bad frame');
          const { c } = JSON.parse(frame);
          const [, key] = await this.keys;
          const plain = await subtle.decrypt({ name: 'AES-GCM', iv: nonce(this.received), additionalData: utf8.encode(LABEL) }, key, unb64u(c));
          this.received++;
          return JSON.parse(fromUtf8.decode(plain));
        } catch (err) {
          this.broken = true;
          throw err;
        }
      });
      this.recvQueue = task.catch(() => {});
      return task;
    }
  }

  /** The QR code's text: an https link to the relay's /pair page, with everything else in the fragment (never sent to a server). */
  function pairLink({ relay, room, hqPub, code, name }) {
    const params = new URLSearchParams({ v: String(VERSION), r: room, k: b64u(hqPub), c: b64u(code), n: name });
    return `${relay.replace(/\/+$/, '')}/pair#${params}`;
  }

  /** Reads a pairing link back (the app does the same in Kotlin); null when it is not one. */
  function readPairLink(text) {
    try {
      const url = new URL(text);
      if (url.protocol !== 'https:' || url.pathname !== '/pair') return null;
      const p = new URLSearchParams(url.hash.slice(1));
      if (p.get('v') !== String(VERSION) || !/^[A-Za-z0-9_-]{22,64}$/.test(p.get('r') || '')) return null;
      return { relay: url.origin, room: p.get('r'), hqPub: unb64u(p.get('k'), PUBLIC_LEN), code: unb64u(p.get('c'), CODE_LEN), name: p.get('n') || 'HQ' };
    } catch {
      return null;
    }
  }

  return {
    VERSION, LABEL, PUBLIC_LEN, CODE_LEN, b64u, unb64u, random, sha256, generate, publicRaw, importPublic, dh, hkdf, hmac, same,
    phoneId, pairProof, sessionKeys, Channel, pairLink, readPairLink,
  };
})();

if (typeof module !== 'undefined') module.exports = PhoneLink;
