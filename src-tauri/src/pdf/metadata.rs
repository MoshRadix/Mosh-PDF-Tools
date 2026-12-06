//! Writes audit metadata (machine name, user name, IP address, timestamp,
//! and whether a signature was inserted) into the saved PDF's /Info dictionary.

use std::net::UdpSocket;
use std::time::{SystemTime, UNIX_EPOCH};

use lopdf::{Dictionary, Document, Object};

fn machine_name() -> String {
    std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .unwrap_or_else(|_| "unknown".into())
}

fn user_name() -> String {
    std::env::var("USERNAME")
        .or_else(|_| std::env::var("USER"))
        .unwrap_or_else(|_| "unknown".into())
}

fn local_ip() -> String {
    if let Ok(sock) = UdpSocket::bind("0.0.0.0:0") {
        if sock.connect("8.8.8.8:80").is_ok() {
            if let Ok(addr) = sock.local_addr() {
                return addr.ip().to_string();
            }
        }
    }
    "127.0.0.1".into()
}

/// Converts a Unix timestamp (seconds) into `(year, month, day, hour, min, sec)` UTC.
fn utc_ymdhms(secs: u64) -> (i64, u32, u32, u32, u32, u32) {
    let days = (secs / 86400) as i64;
    let rem = (secs % 86400) as u32;
    let hour = rem / 3600;
    let min = (rem % 3600) / 60;
    let sec = rem % 60;

    // Howard Hinnant's civil-from-days algorithm.
    let z = days + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = (z - era * 146097) as u32;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if m <= 2 { 1 } else { 0 };
    (year, m, d, hour, min, sec)
}

pub fn apply_audit_metadata(doc: &mut Document, signature_inserted: bool) {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let (y, m, d, hh, mm, ss) = utc_ymdhms(secs);
    let pdf_date = format!("D:{y:04}{m:02}{d:02}{hh:02}{mm:02}{ss:02}Z");
    let iso_date = format!("{y:04}-{m:02}-{d:02} {hh:02}:{mm:02}:{ss:02} UTC");

    let machine = machine_name();
    let user = user_name();
    let ip = local_ip();
    let sig_flag = if signature_inserted { "Yes" } else { "No" };

    let info_id = match doc.trailer.get(b"Info").and_then(Object::as_reference) {
        Ok(id) => id,
        Err(_) => {
            let id = doc.add_object(Dictionary::new());
            doc.trailer.set("Info", id);
            id
        }
    };

    if let Ok(Object::Dictionary(info)) = doc.get_object_mut(info_id) {
        info.set("Producer", Object::string_literal("Mosh PDF Tools"));
        info.set("ModDate", Object::string_literal(pdf_date.as_str()));
        if !info.has(b"CreationDate") {
            info.set("CreationDate", Object::string_literal(pdf_date.as_str()));
        }
        info.set("MachineName", Object::string_literal(machine.as_str()));
        info.set("UserName", Object::string_literal(user.as_str()));
        info.set("IPAddress", Object::string_literal(ip.as_str()));
        info.set("SavedAt", Object::string_literal(iso_date.as_str()));
        info.set("SignatureInserted", Object::string_literal(sig_flag));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pdf::compose::tests::sample_doc;

    #[test]
    fn audit_metadata_is_written_to_info() {
        let mut doc = sample_doc(1, "Meta");
        apply_audit_metadata(&mut doc, true);
        let info_id = doc.trailer.get(b"Info").unwrap().as_reference().unwrap();
        let info = doc.get_dictionary(info_id).unwrap();
        assert!(info.has(b"MachineName"));
        assert!(info.has(b"UserName"));
        assert!(info.has(b"IPAddress"));
        assert!(info.has(b"SavedAt"));
        assert_eq!(
            lopdf::decode_text_string(info.get(b"SignatureInserted").unwrap()).unwrap(),
            "Yes"
        );
    }
}
