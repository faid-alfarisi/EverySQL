//! Client certificates for SSL connections (MySQL, MariaDB, PostgreSQL).
//!
//! Both drivers use native-tls, which takes the certificate as PEM and the
//! key as PKCS#8 PEM ("BEGIN PRIVATE KEY"). Keys made by MySQL and older
//! OpenSSL are often PKCS#1 ("BEGIN RSA PRIVATE KEY"): those are converted.

use super::{ConnectionConfig, DbResult};
use base64::Engine;

/// A client certificate ready for native-tls.
pub struct ClientCert {
    /// One or more "CERTIFICATE" PEM blocks (the client's first).
    pub cert: Vec<u8>,
    /// The private key as PKCS#8 PEM.
    pub key: Vec<u8>,
}

impl ClientCert {
    pub fn identity(&self) -> DbResult<native_tls::Identity> {
        native_tls::Identity::from_pkcs8(&self.cert, &self.key)
            .map_err(|e| format!("The client certificate and key do not fit together or are not supported: {e}"))
    }
}

/// The connection's client certificate, if SSL is on and one is set.
/// The key may be in its own file or in the certificate file.
pub fn client_cert(cfg: &ConnectionConfig) -> DbResult<Option<ClientCert>> {
    let cert_file = cfg.ssl_cert_file.trim();
    let key_file = cfg.ssl_key_file.trim();
    if !cfg.ssl || (cert_file.is_empty() && key_file.is_empty()) {
        return Ok(None);
    }
    if cert_file.is_empty() {
        return Err("Choose the client certificate file too, not only the key.".into());
    }
    let read = |path: &str, what: &str| {
        std::fs::read_to_string(path).map_err(|e| format!("Could not read the client {what} {path}: {e}"))
    };
    let cert_text = read(cert_file, "certificate")?;
    let key_text = if key_file.is_empty() { cert_text.clone() } else { read(key_file, "key")? };
    from_pem(&cert_text, &key_text).map(Some)
}

fn from_pem(cert_text: &str, key_text: &str) -> DbResult<ClientCert> {
    let certs: Vec<String> = pem_blocks(cert_text)
        .into_iter()
        .filter(|(label, _)| label == "CERTIFICATE")
        .map(|(label, der)| to_pem(&label, &der))
        .collect();
    if certs.is_empty() {
        return Err("The client certificate must be a PEM file (\"-----BEGIN CERTIFICATE-----\"). \
             For a .p12/.pfx file, convert it first: openssl pkcs12 -in client.p12 -out client.pem -nodes"
            .into());
    }

    let convert = "convert it first: openssl pkcs8 -topk8 -nocrypt -in client-key.pem -out client-key-pkcs8.pem";
    let mut key = None;
    for (label, der) in pem_blocks(key_text) {
        key = Some(match label.as_str() {
            "PRIVATE KEY" => to_pem("PRIVATE KEY", &der),
            "RSA PRIVATE KEY" => to_pem("PRIVATE KEY", &rsa_pkcs1_to_pkcs8(&der)),
            "ENCRYPTED PRIVATE KEY" => {
                return Err(format!("The client key is protected with a passphrase, which is not supported; {convert}"))
            }
            "EC PRIVATE KEY" => return Err(format!("This EC key format is not supported; {convert}")),
            _ => continue,
        });
        break;
    }
    let key = key.ok_or_else(|| "No private key found: choose the client key file (\"-----BEGIN PRIVATE KEY-----\").".to_string())?;
    Ok(ClientCert { cert: certs.join("").into_bytes(), key: key.into_bytes() })
}

/// The PEM blocks of a text as (label, DER bytes); unreadable blocks are skipped.
fn pem_blocks(text: &str) -> Vec<(String, Vec<u8>)> {
    let mut out = Vec::new();
    let mut rest = text;
    while let Some(start) = rest.find("-----BEGIN ") {
        let after = &rest[start + 11..];
        let Some(label_end) = after.find("-----") else { break };
        let label = after[..label_end].to_string();
        let body = &after[label_end + 5..];
        let end_marker = format!("-----END {label}-----");
        let Some(end) = body.find(&end_marker) else { break };
        let b64: String = body[..end].chars().filter(|c| !c.is_whitespace()).collect();
        if let Ok(der) = base64::engine::general_purpose::STANDARD.decode(b64) {
            out.push((label, der));
        }
        rest = &body[end + end_marker.len()..];
    }
    out
}

fn to_pem(label: &str, der: &[u8]) -> String {
    let b64 = base64::engine::general_purpose::STANDARD.encode(der);
    let mut s = format!("-----BEGIN {label}-----\n");
    for chunk in b64.as_bytes().chunks(64) {
        s.push_str(std::str::from_utf8(chunk).unwrap_or_default());
        s.push('\n');
    }
    s.push_str(&format!("-----END {label}-----\n"));
    s
}

/// Wraps a PKCS#1 RSA key in a PKCS#8 PrivateKeyInfo:
/// SEQUENCE { INTEGER 0, SEQUENCE { OID rsaEncryption, NULL }, OCTET STRING key }.
fn rsa_pkcs1_to_pkcs8(pkcs1: &[u8]) -> Vec<u8> {
    const RSA_ENCRYPTION: [u8; 9] = [0x2A, 0x86, 0x48, 0x86, 0xF7, 0x0D, 0x01, 0x01, 0x01];
    let mut algorithm = tlv(0x06, &RSA_ENCRYPTION);
    algorithm.extend_from_slice(&[0x05, 0x00]);
    let mut info = tlv(0x02, &[0]);
    info.extend(tlv(0x30, &algorithm));
    info.extend(tlv(0x04, pkcs1));
    tlv(0x30, &info)
}

/// One DER element: tag, length, content.
fn tlv(tag: u8, content: &[u8]) -> Vec<u8> {
    let mut out = vec![tag];
    let len = content.len();
    if len < 0x80 {
        out.push(len as u8);
    } else {
        let bytes: Vec<u8> = len.to_be_bytes().into_iter().skip_while(|b| *b == 0).collect();
        out.push(0x80 | bytes.len() as u8);
        out.extend(bytes);
    }
    out.extend_from_slice(content);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn der_lengths() {
        assert_eq!(tlv(0x04, &[1, 2]), vec![0x04, 2, 1, 2]);
        let long = tlv(0x04, &[0; 200]);
        assert_eq!(&long[..3], &[0x04, 0x81, 200]);
        let longer = tlv(0x04, &[0; 1200]);
        assert_eq!(&longer[..4], &[0x04, 0x82, 0x04, 0xB0]);
    }

    #[test]
    fn explains_unsupported_files() {
        let e = from_pem("not a cert", "").err().unwrap();
        assert!(e.contains("PEM"), "{e}");
        let cert = to_pem("CERTIFICATE", &[1, 2, 3]);
        let e = from_pem(&cert, &to_pem("ENCRYPTED PRIVATE KEY", &[1])).err().unwrap();
        assert!(e.contains("passphrase"), "{e}");
        let e = from_pem(&cert, "").err().unwrap();
        assert!(e.contains("No private key"), "{e}");
    }

    /// Needs EVERYSQL_CERT_DIR with client-cert.pem and client-key.pem (PKCS#1),
    /// e.g. the files a MySQL server creates in its data folder.
    #[test]
    #[ignore]
    fn mysql_generated_files_load() {
        let dir = std::path::PathBuf::from(std::env::var("EVERYSQL_CERT_DIR").unwrap());
        let cert = std::fs::read_to_string(dir.join("client-cert.pem")).unwrap();
        let key = std::fs::read_to_string(dir.join("client-key.pem")).unwrap();
        assert!(key.contains("RSA PRIVATE KEY") || key.contains("BEGIN PRIVATE KEY"));
        from_pem(&cert, &key).unwrap().identity().unwrap();
        // The key inside the certificate file works too.
        from_pem(&format!("{cert}{key}"), &format!("{cert}{key}")).unwrap().identity().unwrap();
    }
}
