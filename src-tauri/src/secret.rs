//! Reversible encryption for saved passwords (AES-256-GCM).
//!
//! Stored values look like `enc:v1:<base64 of nonce + ciphertext>`. The key is
//! built into EverySQL, so a connections file still works when the portable
//! folder is copied to another machine, and an exported file can be imported
//! anywhere. This keeps passwords out of plain sight (and out of casual copies
//! of the file); it is not a substitute for protecting the file itself, since
//! anyone with EverySQL can open it.

use aes_gcm::aead::{Aead, AeadCore, KeyInit, OsRng};
use aes_gcm::{Aes256Gcm, Key, Nonce};
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;

const PREFIX: &str = "enc:v1:";

/// Built-in key, split so it isn't one obvious string in the binary.
fn key() -> Key<Aes256Gcm> {
    const A: [u8; 16] = [0x53, 0x9e, 0x1c, 0x7a, 0xd2, 0x44, 0x0b, 0xe8, 0x91, 0x3f, 0x6d, 0xa5, 0x27, 0xc0, 0x58, 0x1e];
    const B: [u8; 16] = [0xb4, 0x02, 0x8f, 0x63, 0x1a, 0xd7, 0x95, 0x4c, 0x2e, 0xf1, 0x70, 0x39, 0xcb, 0x86, 0x0d, 0x5a];
    // Part of the key: changing it makes every saved password unreadable.
    const SALT: &[u8] = b"EverySQL/password/v1";
    let mut k = [0u8; 32];
    for i in 0..32 {
        let base = if i < 16 { A[i] } else { B[i - 16] };
        k[i] = base ^ SALT[i % SALT.len()].rotate_left((i % 7) as u32);
    }
    k.into()
}

pub fn encrypt(plain: &str) -> String {
    let cipher = Aes256Gcm::new(&key());
    let nonce = Aes256Gcm::generate_nonce(&mut OsRng);
    let ct = cipher.encrypt(&nonce, plain.as_bytes()).expect("AES-GCM encryption cannot fail for in-memory data");
    let mut out = nonce.to_vec();
    out.extend_from_slice(&ct);
    format!("{PREFIX}{}", B64.encode(out))
}

/// Whether a stored value is already encrypted.
pub fn is_encrypted(stored: &str) -> bool {
    stored.starts_with(PREFIX)
}

/// Decrypts a stored value. Values without the prefix are plain text from an
/// older version and are returned as they are.
pub fn decrypt(stored: &str) -> Result<String, String> {
    let Some(b64) = stored.strip_prefix(PREFIX) else { return Ok(stored.to_string()) };
    let raw = B64.decode(b64).map_err(|_| "Saved password is damaged (bad encoding)".to_string())?;
    if raw.len() < 12 {
        return Err("Saved password is damaged (too short)".into());
    }
    let (nonce, ct) = raw.split_at(12);
    let plain = Aes256Gcm::new(&key())
        .decrypt(Nonce::from_slice(nonce), ct)
        .map_err(|_| "Saved password could not be decrypted".to_string())?;
    String::from_utf8(plain).map_err(|_| "Saved password is not valid text".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trip() {
        for pw in ["", "s3cret", "pässwörd ✓ with spaces", &"x".repeat(500)] {
            let e = encrypt(pw);
            assert!(is_encrypted(&e));
            assert!(!e.contains(pw) || pw.is_empty());
            assert_eq!(decrypt(&e).unwrap(), pw);
        }
    }

    #[test]
    fn nonce_is_random() {
        assert_ne!(encrypt("same"), encrypt("same"));
    }

    #[test]
    fn plain_legacy_values_pass_through() {
        assert_eq!(decrypt("old-plain").unwrap(), "old-plain");
    }

    #[test]
    fn tampering_is_detected() {
        let mut e = encrypt("hello");
        e.pop();
        e.push(if e.ends_with('A') { 'B' } else { 'A' });
        assert!(decrypt(&e).is_err() || decrypt(&e).unwrap() != "hello");
    }
}
