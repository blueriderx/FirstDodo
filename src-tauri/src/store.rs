//! 진도와 악보를 앱 데이터 폴더에 JSON 파일로 저장한다.
use serde_json::{json, Value};
use std::{
    fs, io,
    path::{Path, PathBuf},
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Manager, State};

pub struct Lock(pub Mutex<()>);

fn text(e: impl std::fmt::Display) -> String {
    e.to_string()
}

pub fn dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path().app_data_dir().map_err(text)
}

/// 쓰는 도중 꺼져도 기존 파일이 깨지지 않게 임시 파일에 쓰고 바꿔치기한다.
pub fn write(path: &Path, value: &Value) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(text)?;
    }
    let tmp = path.with_extension("tmp");
    fs::write(&tmp, value.to_string()).map_err(text)?;
    fs::rename(&tmp, path).map_err(text)
}

pub fn read(path: &Path) -> io::Result<Value> {
    serde_json::from_slice(&fs::read(path)?).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))
}

/// 화면에서 온 id가 폴더 밖을 가리키지 못하게 한다.
fn valid_id(id: &str) -> bool {
    id.strip_prefix("song-").is_some_and(|s| {
        (1..=24).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
    })
}

fn song_path(app: &AppHandle, id: &str) -> Result<PathBuf, String> {
    if !valid_id(id) {
        return Err("잘못된 악보 id".into());
    }
    Ok(dir(app)?.join("songs").join(format!("{id}.json")))
}

#[tauri::command]
pub fn load_all(app: AppHandle, lock: State<Lock>) -> Result<Value, String> {
    let _guard = lock.0.lock().map_err(text)?;
    load_dir(&dir(&app)?)
}

/// 깨진 진도 파일을 옮긴 이름(broken)과 읽지 못한 악보 수(badSongs)도 함께 돌려줘 화면이 알릴 수 있게 한다.
fn load_dir(base: &Path) -> Result<Value, String> {
    let file = base.join("progress.json");
    let mut broken = Value::Null;
    let progress = match read(&file) {
        Ok(v) => v,
        // 깨진 파일은 지우지 않고 옆으로 치워 둔다
        Err(e) if e.kind() == io::ErrorKind::InvalidData => {
            let at = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
            let name = format!("progress.broken-{at}.json");
            fs::rename(&file, base.join(&name)).map_err(text)?;
            broken = name.into();
            Value::Null
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => Value::Null,
        Err(e) => return Err(text(e)),
    };
    let mut songs = Vec::new();
    let mut bad = 0;
    if let Ok(entries) = fs::read_dir(base.join("songs")) {
        for path in entries.flatten().map(|e| e.path()) {
            if path.extension().is_some_and(|x| x == "json") {
                match read(&path) {
                    Ok(v) => songs.push(v),
                    Err(_) => bad += 1,
                }
            }
        }
    }
    Ok(json!({ "progress": progress, "songs": songs, "dir": base.to_string_lossy(), "broken": broken, "badSongs": bad }))
}

#[tauri::command]
pub fn save_progress(app: AppHandle, lock: State<Lock>, value: Value) -> Result<(), String> {
    let _guard = lock.0.lock().map_err(text)?;
    write(&dir(&app)?.join("progress.json"), &value)
}

#[tauri::command]
pub fn save_song(app: AppHandle, lock: State<Lock>, id: String, value: Value) -> Result<(), String> {
    let _guard = lock.0.lock().map_err(text)?;
    write(&song_path(&app, &id)?, &value)
}

#[tauri::command]
pub fn delete_song(app: AppHandle, lock: State<Lock>, id: String) -> Result<(), String> {
    let _guard = lock.0.lock().map_err(text)?;
    match fs::remove_file(song_path(&app, &id)?) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => Err(text(e)),
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_stay_inside_the_folder() {
        assert!(valid_id("song-my3ur75jcd6w"));
        for bad in ["", "song-", "song-../x", "song-A", "progress", "song-aaaaaaaaaaaaaaaaaaaaaaaaaaaaa"] {
            assert!(!valid_id(bad), "{bad}");
        }
    }

    #[test]
    fn write_replaces_and_reads_back() {
        let d = std::env::temp_dir().join(format!("first-dodo-test-{}", std::process::id()));
        let f = d.join("songs").join("a.json");
        write(&f, &json!({ "a": 1 })).unwrap();
        write(&f, &json!({ "a": "도" })).unwrap();
        assert_eq!(read(&f).unwrap(), json!({ "a": "도" }));
        fs::write(&f, "{broken").unwrap();
        assert_eq!(read(&f).unwrap_err().kind(), io::ErrorKind::InvalidData);
        fs::remove_dir_all(d).unwrap();
    }

    #[test]
    fn broken_files_are_kept_and_reported() {
        let d = std::env::temp_dir().join(format!("first-dodo-load-{}", std::process::id()));
        write(&d.join("songs").join("song-a.json"), &json!({ "id": "song-a" })).unwrap();
        fs::write(d.join("songs").join("song-b.json"), "{broken").unwrap();
        fs::write(d.join("progress.json"), "{broken").unwrap();
        let v = load_dir(&d).unwrap();
        let name = v["broken"].as_str().unwrap();
        assert!(d.join(name).exists() && !d.join("progress.json").exists());
        assert_eq!((v["progress"].clone(), v["songs"].as_array().unwrap().len(), v["badSongs"].clone()), (Value::Null, 1, json!(1)));
        assert_eq!(load_dir(&d).unwrap()["broken"], Value::Null);
        fs::remove_dir_all(d).unwrap();
    }
}
