use crate::{NativePaseoDesktopEvents, NativePaseoDesktopSpec};
use rn_gpui_module::ModuleError;
use std::io::{Read, Write};
use std::sync::{Mutex, OnceLock};

static TIMEZONE: OnceLock<String> = OnceLock::new();
static LOCALE: OnceLock<String> = OnceLock::new();
static URANDOM: Mutex<Option<std::fs::File>> = Mutex::new(None);

pub struct PaseoDesktop {
    database: Mutex<Option<rusqlite::Connection>>,
}
impl PaseoDesktop {
    fn database(
        &self,
    ) -> Result<std::sync::MutexGuard<'_, Option<rusqlite::Connection>>, ModuleError> {
        let mut guard = self
            .database
            .lock()
            .map_err(|e| ModuleError::new(e.to_string()))?;
        if guard.is_none() {
            let base = std::env::var("XDG_DATA_HOME")
                .map(std::path::PathBuf::from)
                .unwrap_or_else(|_| {
                    std::path::PathBuf::from(std::env::var("HOME").expect("HOME is set"))
                        .join(".local/share")
                });
            let dir = base.join("paseo-gpui");
            std::fs::create_dir_all(&dir).map_err(|e| ModuleError::new(e.to_string()))?;
            *guard = Some(
                rusqlite::Connection::open(dir.join("replica.db"))
                    .map_err(|e| ModuleError::new(e.to_string()))?,
            );
        }
        Ok(guard)
    }
}
impl NativePaseoDesktopSpec for PaseoDesktop {
    fn new(_events: NativePaseoDesktopEvents) -> Self {
        Self {
            database: Mutex::new(None),
        }
    }
    fn sqlite(&self, sql: String, params: String) -> Result<String, ModuleError> {
        let fail = |e: rusqlite::Error| ModuleError::new(e.to_string());
        let db = self.database()?;
        let db = db.as_ref().unwrap();
        if params == "batch" {
            db.execute_batch(&sql).map_err(fail)?;
            return Ok("[]".into());
        }
        let values: Vec<serde_json::Value> =
            serde_json::from_str(&params).map_err(|e| ModuleError::new(e.to_string()))?;
        let values: Vec<rusqlite::types::Value> = values
            .into_iter()
            .map(|v| match v {
                serde_json::Value::Null => rusqlite::types::Value::Null,
                serde_json::Value::String(v) => rusqlite::types::Value::Text(v),
                serde_json::Value::Number(v) => v
                    .as_i64()
                    .map(rusqlite::types::Value::Integer)
                    .unwrap_or_else(|| rusqlite::types::Value::Real(v.as_f64().unwrap())),
                _ => rusqlite::types::Value::Text(v.to_string()),
            })
            .collect();
        let mut stmt = db.prepare_cached(&sql).map_err(fail)?;
        let encoded_keys: Vec<String> = stmt
            .column_names()
            .into_iter()
            .map(|name| {
                let mut key = serde_json::to_string(name).expect("valid column name");
                key.push(':');
                key
            })
            .collect();
        let mut rows = stmt
            .query(rusqlite::params_from_iter(values))
            .map_err(fail)?;
        let mut out = Vec::with_capacity(64);
        out.push(b'[');
        let mut first_row = true;
        while let Some(row) = rows.next().map_err(fail)? {
            if !first_row {
                out.push(b',');
            }
            first_row = false;
            out.push(b'{');
            for (index, key) in encoded_keys.iter().enumerate() {
                if index > 0 {
                    out.push(b',');
                }
                out.extend_from_slice(key.as_bytes());
                match row.get_ref(index).map_err(fail)? {
                    rusqlite::types::ValueRef::Null => out.extend_from_slice(b"null"),
                    rusqlite::types::ValueRef::Integer(v) => {
                        write!(&mut out, "{v}").map_err(|e| ModuleError::new(e.to_string()))?;
                    }
                    rusqlite::types::ValueRef::Real(v) => match serde_json::Number::from_f64(v) {
                        Some(n) => serde_json::to_writer(&mut out, &n)
                            .map_err(|e| ModuleError::new(e.to_string()))?,
                        None => out.extend_from_slice(b"null"),
                    },
                    rusqlite::types::ValueRef::Text(v) => match std::str::from_utf8(v) {
                        Ok(s) => serde_json::to_writer(&mut out, s)
                            .map_err(|e| ModuleError::new(e.to_string()))?,
                        Err(_) => serde_json::to_writer(&mut out, &String::from_utf8_lossy(v))
                            .map_err(|e| ModuleError::new(e.to_string()))?,
                    },
                    rusqlite::types::ValueRef::Blob(_) => {
                        return Err(ModuleError::new(
                            "Replica store does not support blob columns",
                        ))
                    }
                }
            }
            out.push(b'}');
        }
        out.push(b']');
        String::from_utf8(out).map_err(|e| ModuleError::new(e.to_string()))
    }
    fn timezone(&self) -> Result<String, ModuleError> {
        Ok(TIMEZONE.get_or_init(resolve_timezone).clone())
    }
    fn locale(&self) -> Result<String, ModuleError> {
        Ok(LOCALE.get_or_init(resolve_locale).clone())
    }
    fn sha256(&self, text: String) -> Result<String, ModuleError> {
        use sha2::{Digest, Sha256};
        Ok(format!("{:x}", Sha256::digest(text.as_bytes())))
    }
    fn random_bytes(&self, length: f64) -> Result<Vec<f64>, ModuleError> {
        if !length.is_finite() || length < 0.0 || length > 65536.0 || length.fract() != 0.0 {
            return Err(ModuleError::new("Invalid random byte count"));
        }
        let count = length as usize;
        if count == 0 {
            return Ok(Vec::new());
        }
        let mut bytes = vec![0u8; count];
        let mut guard = URANDOM
            .lock()
            .map_err(|e| ModuleError::new(e.to_string()))?;
        if guard.is_none() {
            *guard = Some(
                std::fs::File::open("/dev/urandom")
                    .map_err(|error| ModuleError::new(error.to_string()))?,
            );
        }
        guard
            .as_mut()
            .unwrap()
            .read_exact(&mut bytes)
            .map_err(|error| ModuleError::new(error.to_string()))?;
        Ok(bytes.into_iter().map(f64::from).collect())
    }
}

fn resolve_timezone() -> String {
    if let Ok(zone) = std::env::var("TZ") {
        let trimmed = zone.trim();
        if !trimmed.is_empty() {
            if let Some(path) = trimmed.strip_prefix(':') {
                if let Some(iana) = zoneinfo_name(std::path::Path::new(path)) {
                    return iana;
                }
                if let Ok(target) = std::fs::read_link(path) {
                    if let Some(iana) = zoneinfo_name(&target) {
                        return iana;
                    }
                }
            }
            return trimmed.trim_start_matches(':').into();
        }
    }
    if let Ok(path) = std::fs::read_link("/etc/localtime") {
        if let Some(iana) = zoneinfo_name(&path) {
            return iana;
        }
    }
    std::fs::read_to_string("/etc/timezone")
        .map(|s| s.trim().into())
        .unwrap_or_else(|_| "UTC".into())
}

fn resolve_locale() -> String {
    ["LC_ALL", "LC_MESSAGES", "LANG"]
        .iter()
        .find_map(|key| std::env::var(key).ok().filter(|v| !v.is_empty()))
        .unwrap_or_else(|| "en_US.UTF-8".into())
}

fn zoneinfo_name(path: &std::path::Path) -> Option<String> {
    path.to_string_lossy()
        .split_once("/zoneinfo/")
        .map(|(_, zone)| zone.trim().to_owned())
        .filter(|zone| !zone.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn service() -> PaseoDesktop {
        PaseoDesktop {
            database: std::sync::Mutex::new(Some(rusqlite::Connection::open_in_memory().unwrap())),
        }
    }
    #[test]
    fn crypto_matches_sha256_and_bounds_random_requests() {
        let service = service();
        assert_eq!(
            service.sha256("abc".into()).unwrap(),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(service.random_bytes(32.0).unwrap().len(), 32);
        assert!(service.random_bytes(65537.0).is_err());
        assert!(service.random_bytes(-1.0).is_err());
    }
    #[test]
    fn replica_transactions_bind_values_and_roll_back() {
        let service = service();
        service
            .sqlite(
                "CREATE TABLE rows (key TEXT PRIMARY KEY, value TEXT);".into(),
                "batch".into(),
            )
            .unwrap();
        service
            .sqlite(
                "INSERT INTO rows VALUES (?, ?)".into(),
                r#"["key","quoted ' value"]"#.into(),
            )
            .unwrap();
        service
            .sqlite(
                "BEGIN IMMEDIATE; DELETE FROM rows; ROLLBACK;".into(),
                "batch".into(),
            )
            .unwrap();
        let result = service
            .sqlite("SELECT key, value FROM rows".into(), "[]".into())
            .unwrap();
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&result).unwrap(),
            serde_json::json!([{"key":"key","value":"quoted ' value"}])
        );
    }
}
