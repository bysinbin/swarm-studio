use crate::brain::find_app_data_dirs;
use rcgen::{
    date_time_ymd, BasicConstraints, Certificate, CertificateParams, DnType,
    ExtendedKeyUsagePurpose, IsCa, KeyPair, KeyUsagePurpose,
};
use rustls::pki_types::{CertificateDer, PrivateKeyDer};
use rustls::ServerConfig;
use std::collections::BTreeSet;
use std::fs;
use std::io::BufReader;
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime};
use tokio_rustls::TlsAcceptor;

#[derive(Clone, Copy, Debug)]
pub struct IsTls(pub bool);

#[derive(Clone)]
pub struct TlsState {
    pub acceptor: TlsAcceptor,
    pub ca_cert_pem: String,
    pub sans: Vec<String>,
    pub custom_cert: bool,
}

fn is_valid_hostname_str(s: &str) -> bool {
    let t = s.trim();
    !t.is_empty()
        && t.len() <= 253
        && t.chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '.')
}

pub fn collect_san_list(extra_hosts: &[String]) -> Vec<String> {
    let mut set = BTreeSet::new();
    set.insert("localhost".to_string());
    set.insert("127.0.0.1".to_string());
    set.insert("::1".to_string());

    for env_key in ["COMPUTERNAME", "HOSTNAME"] {
        if let Ok(val) = std::env::var(env_key) {
            let clean = val.trim().to_ascii_lowercase();
            if is_valid_hostname_str(&clean) {
                set.insert(clean);
            }
        }
    }

    if let Ok(ifaces) = local_ip_address::list_afinet_netifas() {
        for (_, ip) in ifaces {
            match ip {
                IpAddr::V4(v4) if !v4.is_loopback() && !v4.is_unspecified() => {
                    set.insert(v4.to_string());
                }
                IpAddr::V6(v6) => {
                    let seg0 = v6.segments()[0];
                    let is_link_local = (seg0 & 0xffc0) == 0xfe80;
                    if !v6.is_loopback() && !v6.is_unspecified() && !is_link_local {
                        set.insert(v6.to_string());
                    }
                }
                _ => {}
            }
        }
    }

    for h in extra_hosts {
        let clean = h.trim();
        if !clean.is_empty() {
            set.insert(clean.to_string());
        }
    }
    if let Ok(env_hosts) = std::env::var("SWARM_STUDIO_TLS_HOSTS") {
        for part in env_hosts.split(',') {
            let clean = part.trim();
            if !clean.is_empty() {
                set.insert(clean.to_string());
            }
        }
    }

    set.into_iter().collect()
}

fn resolve_tls_dir() -> PathBuf {
    if let Ok(dir) = std::env::var("SWARM_STUDIO_TLS_DIR") {
        let trimmed = dir.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    let dirs = find_app_data_dirs();
    let base = dirs
        .into_iter()
        .next()
        .unwrap_or_else(|| crate::brain::home_dir().join(".gemini").join("antigravity"));
    base.join("sidecar_data")
        .join("swarm-studio")
        .join("tls")
}

fn build_ca_params() -> CertificateParams {
    let mut params = CertificateParams::default();
    params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
    params
        .distinguished_name
        .push(DnType::CommonName, "Swarm Studio Local CA");
    params
        .distinguished_name
        .push(DnType::OrganizationName, "Swarm Studio");
    params.key_usages = vec![
        KeyUsagePurpose::KeyCertSign,
        KeyUsagePurpose::CrlSign,
        KeyUsagePurpose::DigitalSignature,
    ];
    params.not_before = date_time_ymd(2025, 1, 1);
    params.not_after = date_time_ymd(2040, 1, 1);
    params
}

fn generate_leaf_for_ca(
    ca_cert: &Certificate,
    ca_key: &KeyPair,
    sans: &[String],
) -> Result<(String, String), String> {
    let mut leaf_params =
        CertificateParams::new(sans.to_vec()).map_err(|e| format!("Invalid TLS SANs: {}", e))?;
    leaf_params.is_ca = IsCa::NoCa;
    leaf_params
        .distinguished_name
        .push(DnType::CommonName, "Swarm Studio");
    leaf_params
        .distinguished_name
        .push(DnType::OrganizationName, "Swarm Studio");
    leaf_params.key_usages = vec![KeyUsagePurpose::DigitalSignature];
    leaf_params.extended_key_usages = vec![ExtendedKeyUsagePurpose::ServerAuth];

    let now = chrono::Utc::now();
    let nb = now - chrono::Duration::days(1);
    let na = now + chrono::Duration::days(365);
    leaf_params.not_before = date_time_ymd(
        chrono::Datelike::year(&nb),
        chrono::Datelike::month(&nb) as u8,
        chrono::Datelike::day(&nb) as u8,
    );
    leaf_params.not_after = date_time_ymd(
        chrono::Datelike::year(&na),
        chrono::Datelike::month(&na) as u8,
        chrono::Datelike::day(&na) as u8,
    );

    let leaf_key = KeyPair::generate().map_err(|e| format!("Leaf keygen failed: {}", e))?;
    let leaf_cert = leaf_params
        .signed_by(&leaf_key, ca_cert, ca_key)
        .map_err(|e| format!("Leaf cert signing failed: {}", e))?;
    Ok((leaf_cert.pem(), leaf_key.serialize_pem()))
}

fn parse_certs_pem(pem_bytes: &[u8]) -> Result<Vec<CertificateDer<'static>>, String> {
    let mut reader = BufReader::new(pem_bytes);
    let certs: Vec<CertificateDer<'static>> = rustls_pemfile::certs(&mut reader)
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("Failed to parse certificate PEM: {}", e))?;
    if certs.is_empty() {
        return Err("No certificates found in PEM data.".into());
    }
    Ok(certs)
}

fn parse_private_key_pem(pem_bytes: &[u8]) -> Result<PrivateKeyDer<'static>, String> {
    let mut reader = BufReader::new(pem_bytes);
    rustls_pemfile::private_key(&mut reader)
        .map_err(|e| format!("Failed to parse private key PEM: {}", e))?
        .ok_or_else(|| "No private key found in PEM data.".to_string())
}

fn build_acceptor(
    certs: Vec<CertificateDer<'static>>,
    key: PrivateKeyDer<'static>,
) -> Result<TlsAcceptor, String> {
    let _ = rustls::crypto::ring::default_provider().install_default();
    let mut cfg = ServerConfig::builder()
        .with_no_client_auth()
        .with_single_cert(certs, key)
        .map_err(|e| format!("TLS ServerConfig error: {}", e))?;
    cfg.alpn_protocols = vec![b"http/1.1".to_vec()];
    Ok(TlsAcceptor::from(Arc::new(cfg)))
}

fn file_is_fresh(path: &Path, max_age_days: u64) -> bool {
    let Ok(meta) = fs::metadata(path) else {
        return false;
    };
    let Ok(modified) = meta.modified() else {
        return false;
    };
    let Ok(elapsed) = SystemTime::now().duration_since(modified) else {
        return true;
    };
    elapsed < Duration::from_secs(max_age_days * 86_400)
}

pub fn load_or_generate_tls(
    custom_cert: Option<&Path>,
    custom_key: Option<&Path>,
    extra_hosts: &[String],
) -> Result<TlsState, String> {
    if let (Some(cert_p), Some(key_p)) = (custom_cert, custom_key) {
        let cert_pem = fs::read(cert_p)
            .map_err(|e| format!("Failed to read custom TLS cert {}: {}", cert_p.display(), e))?;
        let key_pem = fs::read(key_p)
            .map_err(|e| format!("Failed to read custom TLS key {}: {}", key_p.display(), e))?;
        let certs = parse_certs_pem(&cert_pem)?;
        let key = parse_private_key_pem(&key_pem)?;
        let acceptor = build_acceptor(certs, key)?;
        return Ok(TlsState {
            acceptor,
            ca_cert_pem: String::new(),
            sans: collect_san_list(extra_hosts),
            custom_cert: true,
        });
    }

    let tls_dir = resolve_tls_dir();
    load_or_generate_in_dir(&tls_dir, extra_hosts)
}

fn load_or_generate_in_dir(tls_dir: &Path, extra_hosts: &[String]) -> Result<TlsState, String> {
    fs::create_dir_all(tls_dir)
        .map_err(|e| format!("Failed to create TLS dir {}: {}", tls_dir.display(), e))?;

    let ca_cert_path = tls_dir.join("ca_cert.pem");
    let ca_key_path = tls_dir.join("ca_key.pem");
    let leaf_cert_path = tls_dir.join("server_cert.pem");
    let leaf_key_path = tls_dir.join("server_key.pem");
    let sans_path = tls_dir.join("tls_sans.txt");

    let (ca_cert_pem, ca_key_pem) = if ca_cert_path.exists() && ca_key_path.exists() {
        (
            fs::read_to_string(&ca_cert_path)
                .map_err(|e| format!("Failed to read CA cert: {}", e))?,
            fs::read_to_string(&ca_key_path)
                .map_err(|e| format!("Failed to read CA key: {}", e))?,
        )
    } else {
        let ca_key = KeyPair::generate().map_err(|e| format!("CA keygen failed: {}", e))?;
        let ca_cert = build_ca_params()
            .self_signed(&ca_key)
            .map_err(|e| format!("CA self-sign failed: {}", e))?;
        let c_pem = ca_cert.pem();
        let k_pem = ca_key.serialize_pem();
        fs::write(&ca_cert_path, &c_pem).map_err(|e| format!("Write CA cert failed: {}", e))?;
        fs::write(&ca_key_path, &k_pem).map_err(|e| format!("Write CA key failed: {}", e))?;
        (c_pem, k_pem)
    };

    let sans = collect_san_list(extra_hosts);
    let sans_sig = sans.join("\n");
    let reuse_leaf = leaf_cert_path.exists()
        && leaf_key_path.exists()
        && sans_path.exists()
        && fs::read_to_string(&sans_path).ok().as_deref() == Some(sans_sig.as_str())
        && file_is_fresh(&leaf_cert_path, 300);

    let (leaf_cert_pem, leaf_key_pem) = if reuse_leaf {
        (
            fs::read_to_string(&leaf_cert_path)
                .map_err(|e| format!("Failed to read leaf cert: {}", e))?,
            fs::read_to_string(&leaf_key_path)
                .map_err(|e| format!("Failed to read leaf key: {}", e))?,
        )
    } else {
        let ca_key =
            KeyPair::from_pem(&ca_key_pem).map_err(|e| format!("Reload CA key failed: {}", e))?;
        let ca_cert_for_sign = build_ca_params()
            .self_signed(&ca_key)
            .map_err(|e| format!("Reload CA cert params failed: {}", e))?;
        let (l_cert, l_key) = generate_leaf_for_ca(&ca_cert_for_sign, &ca_key, &sans)?;
        fs::write(&leaf_cert_path, &l_cert)
            .map_err(|e| format!("Write leaf cert failed: {}", e))?;
        fs::write(&leaf_key_path, &l_key).map_err(|e| format!("Write leaf key failed: {}", e))?;
        fs::write(&sans_path, &sans_sig).map_err(|e| format!("Write SAN cache failed: {}", e))?;
        (l_cert, l_key)
    };

    let mut chain = parse_certs_pem(leaf_cert_pem.as_bytes())?;
    let ca_certs = parse_certs_pem(ca_cert_pem.as_bytes())?;
    chain.extend(ca_certs);
    let key = parse_private_key_pem(leaf_key_pem.as_bytes())?;
    let acceptor = build_acceptor(chain, key)?;

    Ok(TlsState {
        acceptor,
        ca_cert_pem,
        sans,
        custom_cert: false,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::auth::random_hex;

    #[test]
    fn generate_and_reload_ca_and_leaf() {
        let tmp = std::env::temp_dir().join(format!("ss_tls_test_{}", random_hex(6)));
        let s1 = load_or_generate_in_dir(&tmp, &["192.168.50.97".to_string()]).unwrap();
        assert!(s1.ca_cert_pem.contains("BEGIN CERTIFICATE"));
        assert!(!s1.ca_cert_pem.contains("PRIVATE KEY"));
        assert!(s1.sans.iter().any(|x| x == "192.168.50.97"));
        let leaf1 = fs::read_to_string(tmp.join("server_cert.pem")).unwrap();

        // Reload with identical SANs -> reuses both CA and leaf
        let s2 = load_or_generate_in_dir(&tmp, &["192.168.50.97".to_string()]).unwrap();
        assert_eq!(s1.ca_cert_pem, s2.ca_cert_pem);
        let leaf2 = fs::read_to_string(tmp.join("server_cert.pem")).unwrap();
        assert_eq!(leaf1, leaf2);

        // Reload with new extra SAN -> keeps CA, updates leaf
        let s3 = load_or_generate_in_dir(
            &tmp,
            &["192.168.50.97".to_string(), "10.8.0.2".to_string()],
        )
        .unwrap();
        assert_eq!(s1.ca_cert_pem, s3.ca_cert_pem);
        assert!(s3.sans.iter().any(|x| x == "10.8.0.2"));
        let leaf3 = fs::read_to_string(tmp.join("server_cert.pem")).unwrap();
        assert_ne!(leaf1, leaf3);

        let _ = fs::remove_dir_all(tmp);
    }
}
