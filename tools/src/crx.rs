//! Chrome's CRX3 developer proof and self-hosted update manifest.
use super::{Result, copy_tree, hex_digest, release, store};
use aws_lc_rs::{
    encoding::{AsDer, PublicKeyX509Der},
    rand::SystemRandom,
    rsa::KeyPair,
    signature::{KeyPair as _, RSA_PKCS1_2048_8192_SHA256, RSA_PKCS1_SHA256, UnparsedPublicKey},
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use prost::Message;
use quick_xml::Writer;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    io::{Cursor, Read, Write},
    path::Path,
};
use url::Url;

const RELEASES: &str = "https://github.com/NDDev-Technocracy-OpenNetwork/nddev-browseruse/releases";
const CRX_PREFIX: &[u8; 8] = b"Cr24\x03\0\0\0";
const SIGNING_PREFIX: &[u8; 16] = b"CRX3 SignedData\0";
const MAX_HEADER: usize = 64 * 1024;
const MAX_CRX: u64 = 68 * 1024 * 1024;
const MAX_MANIFEST: u64 = 64 * 1024;
const MAX_KEY: u64 = 8 * 1024;
const RSA_BYTES: usize = 256;
const PKCS8_PEM_LABEL: &str = "PRIVATE KEY";

struct Identity<'a> {
    id: &'a str,
    fingerprint: &'a str,
}

const MANAGED: Identity<'static> = Identity {
    id: "jhoojacnnlnonojgfgkakkllmkcemcjh",
    fingerprint: "97ee902ddbdede9656a0aabbca24c2970845df356d15fd7c49f472347557d72b",
};
// This public key belongs to the qualified unpacked input. It must be replaced
// in the managed channel; an unexpected third identity is a packaging error.
const UNPACKED_FINGERPRINT: &str =
    "b23ae267200a4a204ef90d51e7f5021a22b24ce4096427b771f4d3c3b17b24a0";

#[derive(Message)]
struct CrxFileHeader {
    #[prost(message, optional, tag = "2")]
    sha256_with_rsa: Option<AsymmetricKeyProof>,
    #[prost(bytes = "vec", tag = "10000")]
    signed_header_data: Vec<u8>,
}

#[derive(Message)]
struct AsymmetricKeyProof {
    #[prost(bytes = "vec", tag = "1")]
    public_key: Vec<u8>,
    #[prost(bytes = "vec", tag = "2")]
    signature: Vec<u8>,
}

#[derive(Message)]
struct SignedData {
    #[prost(bytes = "vec", tag = "1")]
    crx_id: Vec<u8>,
}

pub(super) struct Signer {
    key: KeyPair,
    spki: PublicKeyX509Der<'static>,
}

impl Signer {
    pub(super) fn release(input: impl Read) -> Result<Self> {
        let mut secret = String::new();
        input.take(MAX_KEY + 1).read_to_string(&mut secret)?;
        if secret.trim().is_empty() {
            return Err("missing CRX signing key".into());
        }
        if secret.len() as u64 > MAX_KEY {
            return Err("CRX signing key exceeds its bound".into());
        }
        let text = secret.trim();
        let begin = format!("-----BEGIN {PKCS8_PEM_LABEL}-----");
        let end = format!("-----END {PKCS8_PEM_LABEL}-----");
        let encoded = if let Some(pem) = text.strip_prefix(&begin) {
            pem.strip_suffix(&end)
                .ok_or("invalid PKCS#8 PEM signing key")?
        } else {
            text
        };
        let encoded: String = encoded.split_ascii_whitespace().collect();
        let der = STANDARD
            .decode(encoded)
            .map_err(|_| "invalid base64 PKCS#8 signing key")?;
        let key = KeyPair::from_pkcs8(&der).map_err(|_| "invalid RSA PKCS#8 signing key")?;
        let signer = Self::new(key)?;
        MANAGED.check(signer.spki.as_ref())?;
        Ok(signer)
    }

    fn new(key: KeyPair) -> Result<Self> {
        if key.public_modulus_len() != RSA_BYTES {
            return Err("CRX signing requires an RSA-2048 key".into());
        }
        let spki = key
            .public_key()
            .as_der()
            .map_err(|_| "could not encode signing key SPKI")?;
        Ok(Self { key, spki })
    }

    fn sign(&self, archive: &[u8]) -> Result<Vec<u8>> {
        let key_hash = Sha256::digest(self.spki.as_ref());
        let signed_header_data = SignedData {
            crx_id: key_hash[..16].to_vec(),
        }
        .encode_to_vec();
        let mut signature = vec![0; RSA_BYTES];
        self.key
            .sign(
                &RSA_PKCS1_SHA256,
                &SystemRandom::new(),
                &signed_message(&signed_header_data, archive)?,
                &mut signature,
            )
            .map_err(|_| "CRX signing failed")?;
        let header = CrxFileHeader {
            sha256_with_rsa: Some(AsymmetricKeyProof {
                public_key: self.spki.as_ref().to_vec(),
                signature,
            }),
            signed_header_data,
        }
        .encode_to_vec();
        let mut crx = Vec::with_capacity(12 + header.len() + archive.len());
        crx.extend(CRX_PREFIX);
        crx.extend(u32::try_from(header.len())?.to_le_bytes());
        crx.extend(header);
        crx.extend(archive);
        Ok(crx)
    }
}

impl Identity<'_> {
    fn check(&self, spki: &[u8]) -> Result {
        let digest = Sha256::digest(spki);
        if hex_digest(&digest) != self.fingerprint || extension_id(&digest.into()) != self.id {
            return Err("CRX signing key does not match the pinned extension identity".into());
        }
        Ok(())
    }
}

pub(super) fn extension_id(key_hash: &[u8; 32]) -> String {
    key_hash[..16]
        .iter()
        .flat_map(|byte| {
            [
                char::from(b'a' + (byte >> 4)),
                char::from(b'a' + (byte & 15)),
            ]
        })
        .collect()
}

fn signed_message(header: &[u8], archive: &[u8]) -> Result<Vec<u8>> {
    let mut message = Vec::with_capacity(SIGNING_PREFIX.len() + 4 + header.len() + archive.len());
    message.extend(SIGNING_PREFIX);
    message.extend(u32::try_from(header.len())?.to_le_bytes());
    message.extend(header);
    message.extend(archive);
    Ok(message)
}

fn verified_archive<'a>(crx: &'a [u8], identity: &Identity<'_>) -> Result<&'a [u8]> {
    let file = crx.strip_prefix(CRX_PREFIX).ok_or("expected a CRX3 file")?;
    let (length, rest) = file.split_first_chunk().ok_or("missing CRX3 header size")?;
    let length = usize::try_from(u32::from_le_bytes(*length))?;
    let (header, archive) = rest
        .split_at_checked(length)
        .filter(|_| length <= MAX_HEADER)
        .ok_or("invalid CRX3 header size")?;
    let header = CrxFileHeader::decode(header)?;
    let proof = header.sha256_with_rsa.ok_or("missing CRX3 RSA proof")?;
    identity.check(&proof.public_key)?;
    let data = SignedData::decode(header.signed_header_data.as_slice())?;
    if data.crx_id != Sha256::digest(&proof.public_key)[..16] || proof.signature.len() != RSA_BYTES
    {
        return Err("invalid CRX3 ID or signature length".into());
    }
    UnparsedPublicKey::new(&RSA_PKCS1_2048_8192_SHA256, proof.public_key)
        .verify(
            &signed_message(&header.signed_header_data, archive)?,
            &proof.signature,
        )
        .map_err(|_| "invalid CRX3 signature")?;
    Ok(archive)
}

fn https(address: &str) -> Result<Url> {
    let url = Url::parse(address).map_err(|_| "expected an absolute HTTPS URL")?;
    if !address.starts_with("https://")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err("expected an absolute HTTPS URL without credentials or fragment".into());
    }
    Ok(url)
}

fn chrome_version(value: &Value) -> Result<&str> {
    let version = value.as_str().ok_or("missing Chrome version field")?;
    if version.split('.').count() > 4
        || !version.split('.').all(|part| {
            !part.is_empty()
                && (part.len() == 1 || !part.starts_with('0'))
                && part.bytes().all(|byte| byte.is_ascii_digit())
                && part.parse::<u16>().is_ok()
        })
    {
        return Err("invalid Chrome version field".into());
    }
    Ok(version)
}

fn bounded(mut file: impl Read, limit: u64) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    (&mut file).take(limit + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > limit {
        return Err("CRX input exceeds its bound".into());
    }
    Ok(bytes)
}

fn signed_manifest(archive: &[u8]) -> Result<Value> {
    let mut zip = zip::ZipArchive::new(Cursor::new(archive))?;
    let manifest = zip.by_name("manifest.json")?;
    if !manifest.is_file() || manifest.size() > MAX_MANIFEST {
        return Err("missing or oversized CRX manifest".into());
    }
    Ok(serde_json::from_slice(&bounded(manifest, MAX_MANIFEST)?)?)
}

fn update_xml(
    id: &str,
    codebase: &Url,
    version: &str,
    minimum: &str,
    hash: &str,
) -> Result<Vec<u8>> {
    use quick_xml::events::{BytesDecl, Event};

    let mut xml = Writer::new_with_indent(Vec::new(), b' ', 2);
    xml.write_event(Event::Decl(BytesDecl::new("1.0", Some("UTF-8"), None)))?;
    xml.create_element("gupdate")
        .with_attribute(("xmlns", "http://www.google.com/update2/response"))
        .with_attribute(("protocol", "2.0"))
        .write_inner_content(|xml| {
            xml.create_element("app")
                .with_attribute(("appid", id))
                .write_inner_content(|xml| {
                    xml.create_element("updatecheck")
                        .with_attribute(("codebase", codebase.as_str()))
                        .with_attribute(("version", version))
                        .with_attribute(("prodversionmin", minimum))
                        .with_attribute(("hash_sha256", hash))
                        .write_empty()?;
                    Ok(())
                })?;
            Ok(())
        })?;
    let mut bytes = xml.into_inner();
    bytes.push(b'\n');
    Ok(bytes)
}

pub(super) fn package(
    signer: &Signer,
    unpacked: &Path,
    output: &Path,
    source: &str,
    version: &str,
    feed_override: Option<&str>,
) -> Result<Value> {
    package_with_identity(
        &MANAGED,
        signer,
        unpacked,
        output,
        source,
        version,
        feed_override,
    )
}

fn package_with_identity(
    identity: &Identity<'_>,
    signer: &Signer,
    unpacked: &Path,
    output: &Path,
    source: &str,
    version: &str,
    feed_override: Option<&str>,
) -> Result<Value> {
    chrome_version(&json!(version))?;
    identity.check(signer.spki.as_ref())?;
    let filename = format!("nddev-browseruse-{version}.crx");
    let default_feed = format!("{RELEASES}/latest/download/update.xml");
    let default_codebase = format!("{RELEASES}/download/v{version}/{filename}");
    let feed = https(feed_override.unwrap_or(&default_feed))?;
    // Operators mirroring an immutable release may publish it under their own generic HTTPS URL.
    let codebase_override = std::env::var("NDDEV_BROWSERUSE_CRX_CODEBASE").unwrap_or_default();
    let codebase = crx_codebase(&default_codebase, &codebase_override)?;

    let staging = tempfile::tempdir()?;
    let tree = staging.path().join("extension");
    copy_tree(unpacked, &tree)?;
    let build = release::read(&tree.join("BUILD.json"))?;
    if build["source"] != source || build["version"] != version {
        return Err("unpacked extension source or version mismatch".into());
    }
    let manifest_path = tree.join("manifest.json");
    let mut manifest: Value =
        serde_json::from_slice(&bounded(File::open(&manifest_path)?, MAX_MANIFEST)?)?;
    let minimum = stage_manifest(&mut manifest, version, &feed)?;
    fs::write(manifest_path, serde_json::to_vec_pretty(&manifest)?)?;
    let archive = staging.path().join("extension.zip");
    store::zip(&tree, &archive)?;
    let crx = signer.sign(&bounded(File::open(archive)?, MAX_CRX - MAX_HEADER as u64)?)?;
    let xml = feed_for_crx(&crx, identity, &codebase)?;
    fs::write(output.join(&filename), crx)?;
    fs::write(output.join("update.xml"), xml)?;
    Ok(json!({
        "extensionId": identity.id,
        "spkiSha256": identity.fingerprint,
        "minimumChromeVersion": minimum,
        "updateUrl": feed.as_str(),
        "codebase": codebase.as_str(),
        "crx": filename,
        "updateManifest": "update.xml",
    }))
}

fn crx_codebase(default: &str, override_value: &str) -> Result<Url> {
    https(if override_value.is_empty() {
        default
    } else {
        override_value
    })
}

fn stage_manifest(manifest: &mut Value, version: &str, feed: &Url) -> Result<String> {
    if manifest["manifest_version"] != 3 || chrome_version(&manifest["version"])? != version {
        return Err("managed extension manifest does not match the release version".into());
    }
    let minimum = chrome_version(&manifest["minimum_chrome_version"])?.to_owned();
    let object = manifest
        .as_object_mut()
        .ok_or("expected an extension manifest object")?;
    if let Some(key) = object.remove("key") {
        let key = STANDARD.decode(key.as_str().ok_or("invalid manifest key")?)?;
        let digest = hex_digest(&Sha256::digest(key));
        if digest != UNPACKED_FINGERPRINT && digest != MANAGED.fingerprint {
            return Err("managed extension input has an unexpected manifest key".into());
        }
    }
    object.insert("update_url".to_owned(), json!(feed.as_str()));
    Ok(minimum)
}

fn feed_for_crx(crx: &[u8], identity: &Identity<'_>, codebase: &Url) -> Result<Vec<u8>> {
    let manifest = signed_manifest(verified_archive(crx, identity)?)?;
    if manifest["manifest_version"] != 3 {
        return Err("expected a Manifest V3 extension in the CRX".into());
    }
    update_xml(
        identity.id,
        codebase,
        chrome_version(&manifest["version"])?,
        chrome_version(&manifest["minimum_chrome_version"])?,
        &hex_digest(&Sha256::digest(crx)),
    )
}

pub(super) fn regenerate(crx: &Path, codebase: &str, output: &Path) -> Result {
    let codebase = https(codebase)?;
    let crx = bounded(File::open(crx)?, MAX_CRX)?;
    let xml = feed_for_crx(&crx, &MANAGED, &codebase)?;
    let parent = output.parent().filter(|path| !path.as_os_str().is_empty());
    let mut temporary = tempfile::NamedTempFile::new_in(parent.unwrap_or_else(|| Path::new(".")))?;
    temporary.write_all(&xml)?;
    temporary.persist_noclobber(output)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use aws_lc_rs::{encoding::Pkcs8V1Der, rsa::KeySize};
    use quick_xml::{Reader, XmlVersion, events::Event};

    fn signer() -> Signer {
        Signer::new(KeyPair::generate(KeySize::Rsa2048).unwrap()).unwrap()
    }

    fn assert_update_xml(bytes: &[u8], id: &str, codebase: &str, hash: &str) {
        let mut reader = Reader::from_reader(bytes);
        reader.config_mut().trim_text(true);
        let mut elements = Vec::new();
        loop {
            let event = reader.read_event().unwrap();
            let element = match &event {
                Event::Start(element) | Event::Empty(element) => element,
                Event::Eof => break,
                _ => continue,
            };
            let name = element.name();
            elements.push(name.as_ref().to_owned());
            let attribute = |name: &str| {
                element
                    .try_get_attribute(name)
                    .unwrap()
                    .unwrap()
                    .normalized_value(XmlVersion::Explicit1_0)
                    .unwrap()
                    .into_owned()
            };
            match name.as_ref() {
                "gupdate" => {
                    assert_eq!(attribute("xmlns"), "http://www.google.com/update2/response");
                    assert_eq!(attribute("protocol"), "2.0");
                }
                "app" => assert_eq!(attribute("appid"), id),
                "updatecheck" => {
                    assert_eq!(attribute("codebase"), codebase);
                    assert_eq!(attribute("version"), "1.2.3");
                    assert_eq!(attribute("prodversionmin"), "125");
                    assert_eq!(attribute("hash_sha256"), hash);
                }
                other => panic!("unexpected XML element: {other:?}"),
            }
        }
        assert_eq!(elements, ["gupdate", "app", "updatecheck"]);
    }

    #[test]
    fn pinned_public_key_has_the_advertised_id_and_fingerprint() {
        let public = concat!(
            "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAyKVxYu5h2BYoyD/QIP7Gn11y9yw3fpJD",
            "sznnvRXZCzzOjmvg0Kt/i9hvoLTa5fhbx5+hQ6wIgS1XXKsX9/REE5Zr6sTFK0mY6rCzGt4oBC6f",
            "12RG/gsd70QA/H3k745T52hlVLTtq1RQG/u36EJU7EwzkFO/68rqNrgX14yopx4otGNw/XPZoEv",
            "WP7byH4RgFfbDke4eriOzAmorDuH8LxYK2FspUdxujZQ3KvW1IPtdI7MvrSOCiESWBmfuGsH3cf",
            "WkanK38wbSoZFlOEtwcI7H71c5zx2y36SbB0Kivh81f04GQjoBr7sR4AK1Hxl01aBC5x6m/ubl",
            "ZCBuRkhzUwIDAQAB"
        );
        MANAGED.check(&STANDARD.decode(public).unwrap()).unwrap();
    }

    #[test]
    fn release_key_is_required_and_an_ephemeral_pkcs8_key_cannot_replace_it() {
        assert!(
            Signer::release(&b""[..])
                .err()
                .unwrap()
                .to_string()
                .contains("missing")
        );
        let key: Pkcs8V1Der<'static> = signer().key.as_der().unwrap();
        let key = STANDARD.encode(key.as_ref());
        for text in [
            key.clone(),
            format!("-----BEGIN {PKCS8_PEM_LABEL}-----\n{key}\n-----END {PKCS8_PEM_LABEL}-----\n"),
        ] {
            assert!(
                Signer::release(text.as_bytes())
                    .err()
                    .unwrap()
                    .to_string()
                    .contains("does not match")
            );
        }
    }

    #[test]
    fn proof_is_deterministic_and_covers_the_archive_and_serialized_signed_header() {
        let signer = signer();
        let digest = Sha256::digest(signer.spki.as_ref());
        let id = extension_id(&digest.into());
        let fingerprint = hex_digest(&digest);
        let identity = Identity {
            id: &id,
            fingerprint: &fingerprint,
        };
        let archive = b"archive bytes";
        let crx = signer.sign(archive).unwrap();
        assert_eq!(crx, signer.sign(archive).unwrap());
        assert_eq!(verified_archive(&crx, &identity).unwrap(), archive);
        assert!(verified_archive(&crx, &MANAGED).is_err());

        let header_len = u32::from_le_bytes(crx[8..12].try_into().unwrap()) as usize;
        let header = CrxFileHeader::decode(&crx[12..12 + header_len]).unwrap();
        let proof = header.sha256_with_rsa.as_ref().unwrap();
        assert_eq!(proof.public_key, signer.spki.as_ref());
        assert_eq!(
            SignedData::decode(header.signed_header_data.as_slice())
                .unwrap()
                .crx_id,
            digest[..16]
        );

        let mut changed_archive = crx.clone();
        *changed_archive.last_mut().unwrap() ^= 1;
        assert!(verified_archive(&changed_archive, &identity).is_err());

        let mut changed_header = header;
        // A harmless unknown protobuf field leaves the ID intact and must still break the proof.
        changed_header.signed_header_data.extend([0x10, 0x01]);
        let header_bytes = changed_header.encode_to_vec();
        let mut changed = crx[..8].to_vec();
        changed.extend(u32::try_from(header_bytes.len()).unwrap().to_le_bytes());
        changed.extend(header_bytes);
        changed.extend(archive);
        assert!(verified_archive(&changed, &identity).is_err());
    }

    #[test]
    fn the_crx_codebase_defaults_to_releases_and_accepts_only_an_https_mirror() {
        let default = "https://github.com/example/releases/download/v1.2.3/ext.crx";
        assert_eq!(crx_codebase(default, "").unwrap().as_str(), default);
        let mirror = "https://downloads.example.test/v1.2.3/ext.crx?a=1&b=2";
        assert_eq!(crx_codebase(default, mirror).unwrap().as_str(), mirror);
        assert!(crx_codebase(default, "http://downloads.example.test/ext.crx").is_err());
        assert!(crx_codebase(default, "not a url").is_err());
    }

    #[test]
    fn update_xml_escapes_the_https_url_and_keeps_the_full_file_hash() {
        let codebase = "https://downloads.example.test/v1.2.3/addon.crx?a=1&b=2";
        let hash = hex_digest(&Sha256::digest(b"full CRX bytes"));
        let xml = update_xml(MANAGED.id, &https(codebase).unwrap(), "1.2.3", "125", &hash).unwrap();
        assert!(std::str::from_utf8(&xml).unwrap().contains("a=1&amp;b=2"));
        assert_update_xml(&xml, MANAGED.id, codebase, &hash);
        for address in [
            "http://example.test/a.crx",
            "/a.crx",
            "https://user@example.test/a.crx",
        ] {
            assert!(https(address).is_err());
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn managed_packet_reuses_the_qualified_tree_and_has_an_independently_verifiable_proof() {
        use std::process::Command;

        let root = tempfile::tempdir().unwrap();
        let input = root.path().join("unpacked");
        let first = root.path().join("first");
        let second = root.path().join("second");
        for directory in [&input, &first, &second] {
            fs::create_dir(directory).unwrap();
        }
        let manifest_path = input.join("manifest.json");
        let mut manifest: Value = serde_json::from_str(include_str!(
            "../../packages/desktop/extension/manifest.json"
        ))
        .unwrap();
        manifest["version"] = json!("1.2.3");
        fs::write(&manifest_path, serde_json::to_vec(&manifest).unwrap()).unwrap();
        fs::write(
            input.join("BUILD.json"),
            br#"{"source":"fixture","version":"1.2.3"}"#,
        )
        .unwrap();
        fs::write(input.join("NOTICE"), b"Notice fixture").unwrap();
        let signer = signer();
        let digest = Sha256::digest(signer.spki.as_ref());
        let id = extension_id(&digest.into());
        let fingerprint = hex_digest(&digest);
        let identity = Identity {
            id: &id,
            fingerprint: &fingerprint,
        };
        let feed = "https://downloads.example.test/update.xml";
        let package = |directory| {
            package_with_identity(
                &identity,
                &signer,
                &input,
                directory,
                "fixture",
                "1.2.3",
                Some(feed),
            )
        };
        let metadata = package(&first).unwrap();
        assert_eq!(metadata, package(&second).unwrap());
        assert_eq!(metadata["extensionId"], id);
        let name = "nddev-browseruse-1.2.3.crx";
        let bytes = fs::read(first.join(name)).unwrap();
        let xml = fs::read(first.join("update.xml")).unwrap();
        assert_eq!(fs::read(second.join(name)).unwrap(), bytes);
        assert_eq!(fs::read(second.join("update.xml")).unwrap(), xml);
        assert_update_xml(
            &xml,
            &id,
            metadata["codebase"].as_str().unwrap(),
            &hex_digest(&Sha256::digest(&bytes)),
        );
        let mirror = "https://downloads.example.test/v1.2.3/addon.crx?site=a&mode=b";
        let mirrored = feed_for_crx(&bytes, &identity, &https(mirror).unwrap()).unwrap();
        assert_update_xml(&mirrored, &id, mirror, &hex_digest(&Sha256::digest(&bytes)));
        assert_eq!(fs::read(first.join(name)).unwrap(), bytes);
        let check = signed_manifest(verified_archive(&bytes, &identity).unwrap()).unwrap();
        assert!(check.get("key").is_none());
        assert_eq!(check["update_url"], feed);
        assert_eq!(check["version"], "1.2.3");
        assert_eq!(check["minimum_chrome_version"], "125");
        assert!(release::read(&manifest_path).unwrap().get("key").is_some());

        let end = 12 + u32::from_le_bytes(bytes[8..12].try_into().unwrap()) as usize;
        let header = CrxFileHeader::decode(&bytes[12..end]).unwrap();
        let proof = header.sha256_with_rsa.unwrap();
        let mut signed = b"CRX3 SignedData\0".to_vec();
        signed.extend(18_u32.to_le_bytes());
        signed.extend([0x0a, 0x10]);
        signed.extend(&digest[..16]);
        signed.extend(&bytes[end..]);
        fs::write(root.path().join("message"), signed).unwrap();
        fs::write(root.path().join("spki.der"), proof.public_key).unwrap();
        fs::write(root.path().join("signature"), proof.signature).unwrap();
        let output = Command::new("openssl")
            .current_dir(root.path())
            .args([
                "dgst",
                "-sha256",
                "-verify",
                "spki.der",
                "-keyform",
                "DER",
                "-signature",
                "signature",
                "message",
            ])
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );

        manifest["key"] = json!("AA==");
        fs::write(&manifest_path, serde_json::to_vec(&manifest).unwrap()).unwrap();
        assert!(
            package(&first)
                .unwrap_err()
                .to_string()
                .contains("unexpected manifest key")
        );
    }
}
